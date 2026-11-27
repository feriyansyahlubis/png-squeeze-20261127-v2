# PNG Squeeze v2 — custom DEFLATE with optimal parsing

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/feriyansyahlubis/png-squeeze-20261127-v2/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/feriyansyahlubis/png-squeeze-20261127-v2/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for make.fun's **"Squeeze screenshots into the smallest PNG, 27 November 2026"**
(`png-squeeze-01-run-20261127`). One file, `main.ts`, reads stored RGBA
screenshots (1280×720) and rewrites each one losslessly — pixel-exact in every
channel, including the colour of fully transparent pixels — in as few bytes as
it can. Node 22+, no dependencies, nothing installed.

## Approach

Everything in `main.ts` is written from scratch (the PNG decoder, the filters,
the DEFLATE encoder). The pipeline per image:

1. **Own PNG decoder** — parses chunks, inflates with `node:zlib` (decoding
   only), unfilters — to RGBA pixels.
2. **Colour-form screening** — palette (≤256 colours, transparent entries
   first, ordered by count and by luminance), grey / grey+alpha, RGB / RGBA,
   and a tRNS key when a single transparent value is unused by opaque pixels.
3. **Filter screening** — for every form, eight filter candidates are tried:
   one fixed filter (0–4) per row, minimum-sum per row, fewest-distinct-pairs
   per row, and brute force where each row is priced by the encoder's own
   LZ77 cost model against the previous 32 KiB of chosen data. Candidates are
   ranked by size; the best (and, for small forms, the second-best) go to the
   final encoder.
4. **Own DEFLATE encoder (zopfli-style)** — this is the core of the entry.
   Lazy matching over hash chains in a 32 KiB window gives initial cost
   tables; then an **optimal-parse dynamic program** re-parses the whole
   stream for minimum bit cost (literal vs. match, every candidate match
   length at the longest match's distance, with a fast path for very long
   matches), using a deep match search (chain 128, nice length 258).
   Symbols are split into blocks (≤256 KiB of input each), each written with
   fixed or dynamic Huffman — code lengths from a length-limited optimal
   Huffman (package-merge, ≤15 bits) — whichever is smaller, or stored.
   `node:zlib` is used only to *rank* filter candidates while screening;
   **every byte of the answer is produced by this encoder**.
5. **Self-verification** — each answer is decoded again and compared
   pixel-exact with the input; on any mismatch it falls back to a stored PNG
   (never observed in testing).

Deterministic: no clock, no randomness, no environment-dependent branching —
two runs produce byte-identical outputs (verified by sha256).

## Running

```sh
MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts
```

Reads `$MAKEFUN_INPUT_DIR/<id>/image.png` (default `/input`) and writes
`$MAKEFUN_OUTPUT_DIR/<id>/image.png` (default `/output`). A full set of 8
instances takes about 30 s on one CPU (peak memory ~350 MB), inside the
60 s wall.

## Practice-set results

Scored with the kit's checker against `practice/reference/manifest.json`
(scale = make.fun's scale compressor; floor = 2× scale; target = scale/2;
points = 1000 × (floor − bytes)/(floor − target)):

| instance | theme | bytes | scale | floor | target | points |
|----------|-------|------:|------:|------:|------:|------:|
| i001 | flat  | 12,581 | 13,547 | 27,094 | 6,773 | 714.2 |
| i002 | rich  | 51,821 | 55,063 | 110,126 | 27,531 | 705.9 |
| i003 | alpha | 101,236 | 107,892 | 215,784 | 53,946 | 707.8 |
| i004 | grey  | 105,220 | 110,521 | 221,042 | 55,260 | 698.6 |
| i005 | flat  | 17,507 | 18,669 | 37,338 | 9,334 | 708.1 |
| i006 | rich  | 173,229 | 185,295 | 370,590 | 92,647 | 710.1 |
| i007 | alpha | 61,904 | 64,285 | 128,570 | 32,142 | 691.4 |
| i008 | grey  | 24,945 | 26,807 | 53,614 | 13,403 | 713.0 |
| **total** | | | | | | **706.1 / 1000** |

Every instance beats the scale compressor (667 points each) and the house
baseline fixed-paeth (420.4 total on the same set), so the entry qualifies for
a reward place. All 8 answers are valid and pixel-exact; two runs are
byte-identical.

## Licence

MIT — see `LICENSE`.
