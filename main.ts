// png-squeeze v2 — a from-scratch PNG optimiser with its own DEFLATE encoder.
//
// Reads stored RGBA screenshots (1280x720) from $MAKEFUN_INPUT_DIR/<id>/image.png
// and writes a lossless, pixel-exact, much smaller PNG to
// $MAKEFUN_OUTPUT_DIR/<id>/image.png.
//
// Approach (custom, zopfli-flavoured):
//   1. Own PNG decoder (parse chunks, inflate via node:zlib for *decoding* only,
//      unfilter) -> RGBA pixels.
//   2. Screen colour forms: palette (<=256 colours, transparent entries first,
//      by count and by luminance), grey / grey+alpha, RGB / RGBA, tRNS key.
//   3. Per-row filter choice: pass 1 minimum-sum, then pass 2 brute force where
//      each candidate filter is priced by the encoder's own LZ77 cost model
//      (previous 32 KiB of chosen filtered data as dictionary, global Huffman
//      bit costs from pass 1).
//   4. Own DEFLATE encoder: lazy matching over hash chains in a 32 KiB window,
//      length-limited optimal Huffman codes (package-merge), per-block choice
//      between fixed and dynamic Huffman, deterministic work-based budgets.
//      node:zlib is NEVER used to compress the answer.
//
// Deterministic: no clock, no randomness, no environment-dependent branching.
// Plain JavaScript in a .ts file (erasable syntax only) so Node 22/24 run it.

import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
// inflateSync decodes inputs; deflateSync is used ONLY to rank filter
// candidates while screening (the answer's bytes always come from the own
// DEFLATE encoder above). Decoding with node:zlib is not compression.
import { inflateSync, deflateSync } from 'node:zlib';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC / Adler

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Filter one row (cur, stride samples) with `type` into `out` (stride bytes).
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Decode a PNG file (any accepted colour type) to {width, height, rgba}.
// Returns {ok:false, why} on anything unreadable.
function decodePng(bytes) {
  const fail = (why) => ({ ok: false, why });
  if (!(bytes instanceof Uint8Array)) return fail('not bytes');
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) return fail('no PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let ended = false, idatDone = false;
  while (at < bytes.length) {
    if (ended) return fail('bytes after IEND');
    if (at + 12 > bytes.length) return fail('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail('chunk claims missing bytes');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) return fail(`chunk ${type} not allowed`);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (header === null && type !== 'IHDR') return fail('first chunk not IHDR');
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) return fail('IHDR twice');
      if (len !== 13) return fail('IHDR not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.width === 0 || header.height === 0) return fail('zero size');
      if (header.depth !== 8) return fail('bit depth not 8');
      if (!Object.hasOwn(CHANNELS, header.colourType)) return fail('bad colour type');
      if (header.compression !== 0 || header.filter !== 0) return fail('bad compression/filter method');
      if (header.interlace !== 0) return fail('interlaced');
    } else if (type === 'PLTE') {
      if (palette !== null) return fail('PLTE twice');
      if (header.colourType !== 3) return fail('PLTE with non-palette type');
      if (idat.length > 0) return fail('PLTE after IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('tRNS twice');
      if (idat.length > 0) return fail('tRNS after IDAT');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) return fail('tRNS before PLTE');
        if (len > palette.length / 3) return fail('tRNS longer than palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return fail('bad tRNS length');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('tRNS sample over 255');
      } else return fail('tRNS with this colour type');
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('IDAT not in a row');
      if (header.colourType === 3 && palette === null) return fail('IDAT before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) return fail('IEND not empty');
      ended = true;
    }
  }
  if (!ended) return fail('no IEND');
  if (idat.length === 0) return fail('no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    return fail(`IDAT does not inflate: ${String(err && err.message).split('\n')[0]}`);
  }
  if (raw.length !== expected) return fail(`IDAT inflates to ${raw.length}, not ${expected}`);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail(`palette index ${e} out of range`);
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, rgba };
}

function chunkBytes(type, data, out, at) {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(at, data.length);
  out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
  out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
  out.set(data, at + 8);
  view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
  return at + 12 + data.length;
}

// Assemble a PNG: IHDR, optional PLTE/tRNS, one IDAT, IEND.
function pngOf(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = colourType;
  let size = 8 + 12 + 13 + 12 + idat.length + 12;
  if (plte) size += 12 + plte.length;
  if (trns) size += 12 + trns.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = 8;
  at = chunkBytes('IHDR', ihdr, out, at);
  if (plte) at = chunkBytes('PLTE', plte, out, at);
  if (trns) at = chunkBytes('tRNS', trns, out, at);
  at = chunkBytes('IDAT', idat, out, at);
  chunkBytes('IEND', new Uint8Array(0), out, at);
  return out;
}

// A stored (uncompressed) zlib stream of raw — only used as a never-expected
// fallback so an instance is never left unanswered.
function storedZlib(raw) {
  const blocks = Math.max(1, Math.ceil(raw.length / 65535));
  const out = new Uint8Array(2 + raw.length + 5 * blocks + 4);
  out[0] = 0x78; out[1] = 0x01;
  let at = 2;
  for (let k = 0; k < blocks; k++) {
    const from = k * 65535;
    const len = Math.min(65535, raw.length - from);
    out[at] = k === blocks - 1 ? 1 : 0;
    out[at + 1] = len & 0xff; out[at + 2] = len >>> 8;
    out[at + 3] = ~len & 0xff; out[at + 4] = (~len >>> 8) & 0xff;
    out.set(raw.subarray(from, from + len), at + 5);
    at += 5 + len;
  }
  new DataView(out.buffer).setUint32(at, adler32(raw));
  return out;
}

// ---------------------------------------------------------------- Image analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

// The one fully-transparent value the image may key by tRNS instead of an
// alpha channel, or null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette entries: transparent ones first (by alpha), then by `order`.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The candidate forms for an image, in trial order (first wins ties).
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

const chunkOverhead = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------- DEFLATE
// Own encoder. Input: filtered scanlines. Output: one zlib stream.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCode(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}

// Length-limited optimal code lengths (package-merge), maxBits cap.
function codeLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  const m = syms.length;
  if (m === 0) return lengths;
  if (m === 1) { lengths[syms[0]] = 1; return lengths; }
  const mergeSorted = (a, b) => {
    const out = new Array(a.length + b.length);
    let i = 0, j = 0, k = 0;
    while (i < a.length && j < b.length) out[k++] = a[i].f <= b[j].f ? a[i++] : b[j++];
    while (i < a.length) out[k++] = a[i++];
    while (j < b.length) out[k++] = b[j++];
    return out;
  };
  let lists = [];
  const base = syms.map((s) => ({ f: freq[s], syms: [s] }));
  base.sort((a, b) => a.f - b.f);
  lists.push(base);
  for (let level = 1; level < maxBits; level++) {
    const prevList = lists[level - 1];
    const packaged = [];
    for (let k = 0; k + 1 < prevList.length; k += 2) {
      packaged.push({ f: prevList[k].f + prevList[k + 1].f, syms: prevList[k].syms.concat(prevList[k + 1].syms) });
    }
    lists.push(mergeSorted(packaged, lists[0]));
  }
  const last = lists[maxBits - 1];
  const take = Math.min(2 * m - 2, last.length);
  const sorted = last.slice().sort((a, b) => a.f - b.f).slice(0, take);
  const counts = new Map();
  for (const pkg of sorted) for (const s of pkg.syms) counts.set(s, (counts.get(s) || 0) + 1);
  for (const [s, c] of counts) lengths[s] = c;
  // Fallback safety: any symbol left without a length gets maxBits.
  for (const s of syms) if (lengths[s] === 0) lengths[s] = maxBits;
  return lengths;
}

// Canonical codes from lengths; also bit-reversed codes for LSB-first writing.
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(lengths.length);
  const rev = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    if (!lengths[s]) continue;
    const c = nextCode[lengths[s]]++;
    codes[s] = c;
    let r = 0;
    for (let k = 0; k < lengths[s]; k++) r = (r << 1) | ((c >> k) & 1);
    rev[s] = r;
  }
  return { codes, rev, maxLen };
}

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(n) {
    if (this.pos + n + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n + 1024));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  // Write the low `len` bits of val, LSB first.
  put(val, len) {
    this.bitBuf |= (val & ((len === 32 ? 0xffffffff : (1 << len) - 1))) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Write a Huffman code (already bit-reversed) of `len` bits.
  putCode(revCode, len) { this.put(revCode, len); }
  flush() {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0; this.bitCnt = 0;
    }
  }
  // Align to the next byte boundary (for stored blocks).
  align() { this.bitBuf = 0; this.bitCnt = 0; }
  result() { return this.buf.subarray(0, this.pos); }
}

// Fixed Huffman lengths (RFC 1951).
const FIXED_LIT_LEN = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// --- LZ77 with hash chains -----------------------------------------------

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

// A 15-bit hash of three bytes that mixes all of their bits (the naive
// shift-xor hash only kept 5 bits of the first byte, so chains filled with
// false candidates and the chain budget was spent before the real repeats).
function hash3(d, p) {
  return (Math.imul(((d[p] << 16) | (d[p + 1] << 8) | d[p + 2]), 2654435761) >>> 17) & HASH_MASK;
}

// Lazy matching over `data`. Returns the symbol stream plus per-symbol input
// offsets (for block splitting).
function lz77(data, maxChain, niceLen) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const isMatch = new Uint8Array(n + 1);
  const symA = new Uint16Array(n + 1); // literal byte, or match length
  const symB = new Uint16Array(n + 1); // 0, or match distance
  const symPos = new Uint32Array(n + 1); // input byte offset of the symbol
  let nsym = 0;

  const insert = (p) => {
    const h = hash3(data, p);
    prev[p] = head[h];
    head[h] = p;
  };

  // Invariant at loop top: when `pending` is true, the byte at i-1 has not
  // been emitted yet and prevLen/prevDist describe a match starting there.
  // After a match step nothing is pending (the match consumed through i-1).
  let i = 0, prevLen = 0, prevDist = 0, pending = false;
  while (i < n) {
    let curLen = 0, curDist = 0;
    if (i + 3 <= n) {
      const h = hash3(data, i);
      let cur = head[h];
      prev[i] = cur;
      head[h] = i;
      const limit = i > 32768 ? i - 32768 : 0;
      let chain = maxChain;
      const maxLen = Math.min(258, n - i);
      while (cur >= limit && chain-- > 0) {
        // Quick reject: if the byte just past the current best length differs,
        // this candidate cannot beat it. (The hash alone does not prove the
        // first bytes equal, so the real comparison always starts at 0.)
        if (data[cur + curLen] === data[i + curLen]) {
          let len = 0;
          while (len < maxLen && data[cur + len] === data[i + len]) len++;
          if (len > curLen) {
            curLen = len; curDist = i - cur;
            if (len >= niceLen) break;
            // A good (not great) match: keep searching, but bound the work
            // zlib-style to a quarter of the chain instead of nearly none.
            if (len >= 32) chain = Math.min(chain, maxChain >> 2);
          }
        }
        cur = prev[cur];
      }
    }
    if (prevLen >= 3 && curLen <= prevLen) {
      // The match starting at i-1 beats the one at i: emit it.
      isMatch[nsym] = 1; symA[nsym] = prevLen; symB[nsym] = prevDist; symPos[nsym] = i - 1; nsym++;
      const end = i - 1 + prevLen;
      for (let j = i; j < end; j++) if (j + 3 <= n) insert(j);
      i = end;
      prevLen = 0;
      pending = false;
    } else {
      if (pending) { isMatch[nsym] = 0; symA[nsym] = data[i - 1]; symPos[nsym] = i - 1; nsym++; }
      prevLen = curLen; prevDist = curDist;
      i++;
      pending = true;
    }
  }
  // The byte at n-1 is still pending unless the last step was a match that
  // consumed it.
  if (pending) {
    if (prevLen >= 3) {
      isMatch[nsym] = 1; symA[nsym] = prevLen; symB[nsym] = prevDist; symPos[nsym] = n - 1; nsym++;
    } else if (n > 0) {
      isMatch[nsym] = 0; symA[nsym] = data[n - 1]; symPos[nsym] = n - 1; nsym++;
    }
  }
  return { isMatch, symA, symB, symPos, nsym };
}

// --- Block writing ---------------------------------------------------------
// (The final compressed bytes are produced entirely by the code below.
// node:zlib's deflateSync is used ONLY to rank filter candidates while
// screening — never for the answer's bytes. See compressImage.)

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Encode `data` to a zlib stream with the lazy matcher (fast tables pass).
// Splits the symbol stream into blocks of at most BLOCK_BYTES of input each,
// picking fixed/dynamic/stored per block.
const BLOCK_BYTES = 262144;

function encodeDeflate(data, maxChain, niceLen) {
  return symbolsToZlib(lz77(data, maxChain, niceLen), data);
}

// Frequencies of literal/length (0..287) and distance (0..29) symbols in a range.
function blockFreqs(sym, s0, s1) {
  const lit = new Uint32Array(288);
  const dist = new Uint32Array(30);
  for (let s = s0; s < s1; s++) {
    if (sym.isMatch[s]) {
      lit[257 + lenCode(sym.symA[s])]++;
      dist[distCode(sym.symB[s])]++;
    } else lit[sym.symA[s]]++;
  }
  lit[256]++; // end of block
  return { lit, dist };
}

// Cost in bits of writing a symbol range with given code lengths.
function rangeCost(sym, s0, s1, litLen, distLen) {
  let bits = 0;
  for (let s = s0; s < s1; s++) {
    if (sym.isMatch[s]) {
      const lc = lenCode(sym.symA[s]);
      bits += litLen[257 + lc] + LEN_EXTRA[lc] + distLen[distCode(sym.symB[s])] + DIST_EXTRA[distCode(sym.symB[s])];
    } else bits += litLen[sym.symA[s]];
  }
  return bits + litLen[256];
}

// RLE-encode the (litlen + dist) code-length sequence; returns the CL symbols
// as [symbol, extraValue, extraBits] triples.
function rleCodeLengths(lens) {
  const out = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); out.push([18, take - 11, 7]); r -= take; }
      if (r >= 3) { out.push([17, r - 3, 3]); r = 0; }
      while (r-- > 0) out.push([0, 0, 0]);
    } else {
      out.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); out.push([16, take - 3, 2]); r -= take; }
      while (r-- > 0) out.push([v, 0, 0]);
    }
    i += run;
  }
  return out;
}

// Write one dynamic-Huffman block. Returns bits written (for accounting).
function writeDynamicBlock(w, sym, s0, s1, isFinal, litLen, distLen) {
  let hlit = 288, hdist = 30;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const lens = new Uint8Array(hlit + hdist);
  lens.set(litLen.subarray(0, hlit), 0);
  lens.set(distLen.subarray(0, hdist), hlit);
  const rle = rleCodeLengths(lens);
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLen = codeLengths(clFreq, 7);
  const cl = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.put(isFinal ? 1 : 0, 1);
  w.put(2, 2); // BTYPE = 10 dynamic
  w.put(hlit - 257, 5);
  w.put(hdist - 1, 5);
  w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clLen[CL_ORDER[k]], 3);
  for (const [s, extra, ebits] of rle) {
    w.putCode(cl.rev[s], clLen[s]);
    if (ebits) w.put(extra, ebits);
  }
  const litC = canonicalCodes(litLen);
  const distC = canonicalCodes(distLen);
  for (let s = s0; s < s1; s++) {
    if (sym.isMatch[s]) {
      const lc = lenCode(sym.symA[s]);
      w.putCode(litC.rev[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc]) w.put(sym.symA[s] - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(sym.symB[s]);
      w.putCode(distC.rev[dc], distLen[dc]);
      if (DIST_EXTRA[dc]) w.put(sym.symB[s] - DIST_BASE[dc], DIST_EXTRA[dc]);
    } else {
      w.putCode(litC.rev[sym.symA[s]], litLen[sym.symA[s]]);
    }
  }
  w.putCode(litC.rev[256], litLen[256]);
}

// Write one fixed-Huffman block.
function writeFixedBlock(w, sym, s0, s1, isFinal) {
  const litC = canonicalCodes(FIXED_LIT_LEN);
  const distC = canonicalCodes(FIXED_DIST_LEN);
  w.put(isFinal ? 1 : 0, 1);
  w.put(1, 2); // BTYPE = 01 fixed
  for (let s = s0; s < s1; s++) {
    if (sym.isMatch[s]) {
      const lc = lenCode(sym.symA[s]);
      w.putCode(litC.rev[257 + lc], FIXED_LIT_LEN[257 + lc]);
      if (LEN_EXTRA[lc]) w.put(sym.symA[s] - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(sym.symB[s]);
      w.putCode(distC.rev[dc], 5);
      if (DIST_EXTRA[dc]) w.put(sym.symB[s] - DIST_BASE[dc], DIST_EXTRA[dc]);
    } else {
      w.putCode(litC.rev[sym.symA[s]], FIXED_LIT_LEN[sym.symA[s]]);
    }
  }
  w.putCode(litC.rev[256], FIXED_LIT_LEN[256]);
}

// Write a stored (uncompressed) block; splits data into <=65535-byte chunks,
// each its own DEFLATE stored block (BFINAL only on the very last chunk).
function writeStoredBlock(w, data, isFinal) {
  let at = 0;
  do {
    const chunk = data.subarray(at, Math.min(data.length, at + 65535));
    const last = at + chunk.length >= data.length;
    w.put(last && isFinal ? 1 : 0, 1);
    w.put(0, 2); // BTYPE = 00 stored
    w.flush();
    const len = chunk.length;
    w.ensure(len + 4);
    w.buf[w.pos++] = len & 0xff;
    w.buf[w.pos++] = len >>> 8;
    w.buf[w.pos++] = ~len & 0xff;
    w.buf[w.pos++] = (~len >>> 8) & 0xff;
    w.buf.set(chunk, w.pos);
    w.pos += len;
    at += chunk.length;
  } while (at < data.length);
}

// Dynamic block header cost in bits (for the fixed-vs-dynamic choice).
function dynamicHeaderBits(litLen, distLen) {
  let hlit = 288, hdist = 30;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const lens = new Uint8Array(hlit + hdist);
  lens.set(litLen.subarray(0, hlit), 0);
  lens.set(distLen.subarray(0, hdist), hlit);
  const rle = rleCodeLengths(lens);
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLen = codeLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [s, , ebits] of rle) bits += clLen[s] + ebits;
  return bits;
}

// Write a symbol stream as one zlib stream. Splits it into blocks of at
// most BLOCK_BYTES of input each, picking fixed/dynamic/stored per block.
function symbolsToZlib(sym, data) {
  const n = data.length;
  // Block boundaries (symbol indices) by input bytes.
  const bounds = [0];
  let nextCut = BLOCK_BYTES;
  for (let s = 0; s < sym.nsym; s++) {
    const endPos = sym.symPos[s] + (sym.isMatch[s] ? sym.symA[s] : 1);
    if (endPos >= nextCut && s + 1 < sym.nsym) {
      bounds.push(s + 1);
      nextCut += BLOCK_BYTES;
    }
  }
  bounds.push(sym.nsym);
  const w = new BitWriter(Math.max(1024, n >>> 2));
  for (let b = 0; b < bounds.length - 1; b++) {
    const s0 = bounds[b], s1 = bounds[b + 1];
    const isFinal = b === bounds.length - 2;
    const { lit, dist } = blockFreqs(sym, s0, s1);
    const litLen = codeLengths(lit, 15);
    const distLen = codeLengths(dist, 15);
    const dynBits = dynamicHeaderBits(litLen, distLen) + rangeCost(sym, s0, s1, litLen, distLen);
    const fixBits = 3 + rangeCost(sym, s0, s1, FIXED_LIT_LEN, FIXED_DIST_LEN);
    // Stored cost for this block's input bytes.
    let inBytes = 0;
    for (let s = s0; s < s1; s++) inBytes += sym.isMatch[s] ? sym.symA[s] : 1;
    const storedBits = 3 + ((inBytes + 65535) / 65535 | 0) * 40 + inBytes * 8;
    if (storedBits <= dynBits && storedBits <= fixBits) {
      const start = sym.symPos[s0];
      const end = sym.symPos[s1 - 1] + (sym.isMatch[s1 - 1] ? sym.symA[s1 - 1] : 1);
      writeStoredBlock(w, data.subarray(start, end), isFinal);
    } else if (fixBits <= dynBits) {
      writeFixedBlock(w, sym, s0, s1, isFinal);
    } else {
      writeDynamicBlock(w, sym, s0, s1, isFinal, litLen, distLen);
    }
  }
  w.flush();
  const deflate = w.result();
  const out = new Uint8Array(2 + deflate.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflate, 2);
  new DataView(out.buffer).setUint32(2 + deflate.length, adler32(data));
  return { zlib: out, sym };
}

// --- Optimal parsing (dynamic programming, zopfli-style) ------------------
// For a longest match of length L, the DP only needs to try the longest
// length itself plus the largest length of each length-code (the bit cost of
// a match is constant inside one length-code, so a shorter length in the
// same code can only win by ending the match at a better position — and the
// code-boundary maxima cover those ends).
const DP_CANDS = (() => {
  const codeMax = [];
  for (let c = 0; c < 29; c++) codeMax.push(LEN_BASE[c] + (LEN_EXTRA[c] ? (1 << LEN_EXTRA[c]) - 1 : 0));
  const out = [];
  for (let L = 0; L <= 258; L++) {
    const set = new Set([L]);
    for (let c = 0; c < 29; c++) { const m = Math.min(L, codeMax[c]); if (m >= 3) set.add(m); }
    out.push([...set].sort((a, b) => a - b));
  }
  return out;
})();

// Global bit-cost tables (literal 0..287, distance 0..29) from a symbol
// stream's frequencies — the cost model the DP parses against.
function costsFromSym(sym) {
  const { lit, dist } = blockFreqs(sym, 0, sym.nsym);
  const litLen = codeLengths(lit, 15);
  const distLen = codeLengths(dist, 15);
  const litCost = new Float64Array(288);
  const distCost = new Float64Array(30);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] === 0 ? 9 : litLen[i];
  for (let i = 0; i < 30; i++) distCost[i] = distLen[i] === 0 ? 5 : distLen[i];
  return { litCost, distCost };
}

// Minimum-bit-cost parse of `data` by dynamic programming: at each position
// the choice is a literal or a match (any candidate length at the longest
// match's distance). The longest-match search runs fused into the DP loop —
// positions are visited in order, so every position is inserted into the
// hash chains exactly once before it is searched from.
function optimalParse(data, litCost, distCost, maxChain, niceLen) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const cost = new Float64Array(n + 1);
  const choice = new Int16Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  for (let i = 0; i <= n; i++) cost[i] = Infinity;
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choice[i + 1] = 0; }
    if (i + 3 <= n) {
      const h = hash3(data, i);
      let cur = head[h];
      prev[i] = cur;
      head[h] = i;
      const limit = i > 32768 ? i - 32768 : 0;
      let chain = maxChain, bl = 0, bd = 0;
      const maxLen = Math.min(258, n - i);
      while (cur >= limit && chain-- > 0) {
        if (data[cur + bl] === data[i + bl]) {
          let len = 0;
          while (len < maxLen && data[cur + len] === data[i + len]) len++;
          if (len > bl) {
            bl = len; bd = i - cur;
            if (len >= niceLen) break;
            if (len >= 32) chain = Math.min(chain, maxChain >> 2);
          }
        }
        cur = prev[cur];
      }
      if (bl >= 3) {
        const dc = distCode(bd);
        const dcost = distCost[dc] + DIST_EXTRA[dc];
        // A very long match is never worth cutting short to align a later
        // one: only its full length (and the literal) are tried.
        const cands = bl >= 128 ? [bl] : DP_CANDS[bl];
        for (const l of cands) {
          const lcode = lenCode(l);
          const c = ci + litCost[257 + lcode] + LEN_EXTRA[lcode] + dcost;
          if (c < cost[i + l]) { cost[i + l] = c; choice[i + l] = l; choiceDist[i + l] = bd; }
        }
      }
    }
  }
  // Backtrack the choices into a symbol stream.
  const isMatch = new Uint8Array(n + 1);
  const symA = new Uint16Array(n + 1);
  const symB = new Uint16Array(n + 1);
  const symPos = new Uint32Array(n + 1);
  let nsym = 0;
  const rev = [];
  let p = n;
  while (p > 0) {
    const ch = choice[p];
    if (ch === 0) { rev.push([0, data[p - 1], 0, p - 1]); p -= 1; }
    else { rev.push([1, ch, choiceDist[p], p - ch]); p -= ch; }
  }
  rev.reverse();
  for (const [m, a, b, pos] of rev) { isMatch[nsym] = m; symA[nsym] = a; symB[nsym] = b; symPos[nsym] = pos; nsym++; }
  return { isMatch, symA, symB, symPos, nsym };
}

// Final encoder: lazy pass for initial cost tables, then one optimal-parse
// (DP) pass with a deep match search, then write the stream. (A second DP
// pass with re-estimated tables gains under 1% at twice the time, so the
// single pass is the budget the 60 s wall allows.)
function encodeDP(data) {
  const first = lz77(data, 32, 64);
  const tables = costsFromSym(first);
  const sym = optimalParse(data, tables.litCost, tables.distCost, 128, 258);
  return symbolsToZlib(sym, data);
}

// Bit costs of literals / matches from a finished encode, for filter pricing.
function costModel(sym) {
  const { lit, dist } = blockFreqs(sym, 0, sym.nsym);
  const litLen = codeLengths(lit, 15);
  const distLen = codeLengths(dist, 15);
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLen[b] === 0 ? 9 : litLen[b];
  const lenCost = new Float64Array(29);
  const distCost = new Float64Array(30);
  for (let c = 0; c < 29; c++) lenCost[c] = (litLen[257 + c] === 0 ? 9 : litLen[257 + c]) + LEN_EXTRA[c];
  for (let c = 0; c < 30; c++) distCost[c] = (distLen[c] === 0 ? 5 : distLen[c]) + DIST_EXTRA[c];
  return { litCost, lenCost, distCost };
}

// Price one filtered row against the previous 32 KiB of chosen data, using
// the cost model and a last-occurrence-only greedy matcher.
// `work` is scratch reused across calls: {last0, last, buf} where last0 is
// the dictionary index built once per row by the caller.
function priceRow(row, dict, model, work) {
  const { last0, last, buf } = work;
  last.set(last0);
  buf.set(dict, 0);
  buf.set(row, dict.length);
  const base = dict.length;
  const n = base + row.length;
  let cost = 0;
  let i = base;
  while (i < n) {
    let len = 0, dist = 0;
    if (i + 3 <= n) {
      const cand = last[hash3(buf, i)];
      if (cand >= 0 && i - cand <= 32768) {
        let l = 0;
        const max = Math.min(258, n - i);
        while (l < max && buf[cand + l] === buf[i + l]) l++;
        if (l >= 3) { len = l; dist = i - cand; }
      }
      last[hash3(buf, i)] = i;
    }
    if (len >= 3) {
      const lc = lenCode(len);
      cost += model.lenCost[lc] + model.distCost[distCode(dist)];
      for (let j = i + 1; j < i + len && j + 3 <= n; j++) last[hash3(buf, j)] = j;
      i += len;
    } else {
      cost += model.litCost[buf[i]];
      i++;
    }
  }
  return cost;
}

// ---------------------------------------------------------------- Filtering

// Minimum-sum filter choice for every row.
function filterMinsum(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let best = Infinity, type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < best) { best = s; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// One fixed filter for every row (filter 0 — unfiltered — often wins on
// screenshots: identical rows then match across the whole row at once).
function filterFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// Per-row filter by the fewest-distinct-byte-pairs heuristic.
function filterPairs(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let best = Infinity, type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const row = trial[t];
      let n = 0;
      stamp++;
      for (let i = 1; i < row.length; i++) {
        const pair = (row[i - 1] << 8) | row[i];
        if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
      }
      if (n < best) { best = n; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// Brute-force filter choice: each row priced by the encoder's cost model
// against the previous 32 KiB of already-chosen filtered data.
function filterBrute(samples, width, height, bpp, model) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const sums = new Float64Array(5);
  const work = {
    last0: new Int32Array(1 << 15),
    last: new Int32Array(1 << 15),
    buf: new Uint8Array(32768 + stride),
  };
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      sums[t] = signedSum(trial[t]);
    }
    // Only price the three most promising filters by minimum-sum.
    const order = [0, 1, 2, 3, 4].sort((a, b) => sums[a] - sums[b] || a - b);
    const dict = raw.subarray(Math.max(0, at - 32768), at);
    // Index the dictionary once for this row.
    work.last0.fill(-1);
    for (let p = 0; p + 3 <= dict.length; p++) work.last0[hash3(dict, p)] = p;
    let best = Infinity, type = order[0];
    for (let k = 0; k < 3; k++) {
      const t = order[k];
      const c = priceRow(trial[t], dict, model, work);
      if (c < best) { best = c; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- Per-image

function compressImage(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen every form's filter candidates (zlib level 6 size only — see the
  // note at the top of the DEFLATE section), then DP-encode only the forms
  // within 1% of the best screened size: the DP ranking tracks the screen
  // ranking, and the other forms cannot win.
  const screened = [];
  for (const form of forms) {
    const cands = [];
    for (let t = 0; t < 5; t++) cands.push(filterFixed(form.samples, width, height, form.bpp, t));
    cands.push(filterMinsum(form.samples, width, height, form.bpp));
    cands.push(filterPairs(form.samples, width, height, form.bpp));
    const enc0 = encodeDeflate(cands[5], 16, 32);
    const model = costModel(enc0.sym);
    cands.push(filterBrute(form.samples, width, height, form.bpp, model));
    const ranked = cands.map((raw) => ({ raw, size: deflateSync(raw, { level: 6 }).length }));
    ranked.sort((a, b) => a.size - b.size);
    // Keep only the candidates the DP may still encode; the rest are dead
    // weight (each is a full copy of the filtered image).
    ranked.length = Math.min(ranked.length, 2);
    screened.push({ form, ranked, size: ranked[0].size + chunkOverhead(form) });
  }
  screened.sort((a, b) => a.size - b.size);
  const bestSize = screened[0].size;
  let best = null;
  for (const s of screened) {
    if (s.size > bestSize * 1.01) break;
    // The screen can misrank candidates for the DP parser (it ranks by a
    // lazy parse, the DP parses optimally): for small forms, where a DP
    // encode is cheap, also encode the second-ranked candidate.
    const nCand = s.ranked[0].raw.length <= 1200000 ? 2 : 1;
    for (let k = 0; k < Math.min(nCand, s.ranked.length); k++) {
      const enc = encodeDP(s.ranked[k].raw);
      const total = 8 + 25 + 12 + enc.zlib.length + 12 + chunkOverhead(s.form);
      if (best === null || total < best.total) {
        best = { form: s.form, zlib: enc.zlib, total };
      }
    }
  }
  return pngOf(width, height, best.form.colourType, best.form.plte, best.form.trns, best.zlib);
}

// Fallback: stored RGBA PNG of the pixels (always valid, never smaller).
function storedPng(rgba, width, height) {
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  return pngOf(width, height, 6, null, null, storedZlib(raw));
}

function sameRgba(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ---------------------------------------------------------------- Main

function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const ids = readdirSync(inputDir).filter((d) => {
    try { return existsSync(join(inputDir, d, 'image.png')); } catch { return false; }
  }).sort();
  for (const id of ids) {
    const bytes = readFileSync(join(inputDir, id, 'image.png'));
    const img = decodePng(bytes);
    if (!img.ok) throw new Error(`${id}: cannot read input: ${img.why}`);
    let out = compressImage(img.rgba, img.width, img.height);
    // Self-verify: decode the answer and compare pixel-exact.
    const back = decodePng(out);
    if (!back.ok || !sameRgba(back.rgba, img.rgba)) {
      out = storedPng(img.rgba, img.width, img.height);
      const back2 = decodePng(out);
      if (!back2.ok || !sameRgba(back2.rgba, img.rgba)) throw new Error(`${id}: self-verification failed`);
    }
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'image.png'), out);
  }
}

main();
