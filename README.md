# png-squeeze-01 — Squeeze screenshots into the smallest PNG

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Hoppererin/png-squeeze-01-v1/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Hoppererin/png-squeeze-01-v1/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG compressor (Node 22, standard library only) that squeezes 1280x720 RGBA screenshots into the smallest possible PNG.

## How it works

- **Colour-type reduction:** palette (colour type 3) when the image has at most 256 colours, grey (type 0) when every pixel is grey, grey+alpha (type 4) when grey with varying alpha, RGB (type 2) when opaque, RGBA (type 6) otherwise; a single fully-transparent value is keyed with tRNS instead of an alpha channel.
- **Per-row filter selection:** each scanline tries all five PNG filters and keeps the one whose compressed form is smallest (brute force, measured with zlib).
- **DEFLATE:** a from-scratch optimal-parsing deflate (zopfli-style, lazy matching + dynamic-programming block choice) with a Huffman length-repair loop that runs until the Kraft sum is exact; every optimal stream is inflated and compared byte-for-byte before use, falling back to zlib level 9 on any mismatch.
- **Deterministic:** two runs write identical bytes. One run answers all 8 instances in ~46 seconds (limit 60).

## Practice-set score (official scorer)

**708,262** (mean 708.262 points per instance), passed 1, answered 8/8.

| instance | theme | bytes | points |
|---|---|---|---|
| i001 | flat | 12,712 | 707.7 |
| i002 | rich | 52,003 | 703.7 |
| i003 | alpha | 104,008 | 690.7 |
| i004 | grey | 104,969 | 700.2 |
| i005 | flat | 16,663 | 738.3 |
| i006 | rich | 173,367 | 709.6 |
| i007 | alpha | 60,890 | 701.9 |
| i008 | grey | 24,900 | 714.1 |

House baseline (fixed-paeth) scores 420,399 on the same set.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes `/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`).

## License

MIT
