// png-squeeze v1 — lossless PNG recompressor (Node 22, stdlib only).
// Reads /input/<id>/image.png (1280x720 RGBA stored PNG), writes a smaller
// lossless PNG to /output/<id>/image.png. Strategy: reduce the colour type
// (palette / grey / grey+alpha / RGB / RGBA, with tRNS for palette alpha),
// pick one PNG filter per row by a min-sum heuristic, deflate with zlib
// level 9. Deterministic: no clock, no randomness, fixed choices.
import { inflateSync, deflateSync, constants as zc } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG decode (input is colour type 6, 8-bit, non-interlaced) ----------
interface Decoded { width: number; height: number; rgba: Uint8Array }
function decodePng(buf: Buffer): Decoded {
  if (buf.length < 8 || buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) {
    throw new Error('not a PNG');
  }
  let off = 8;
  let width = 0, height = 0, colourType = 0;
  const idat: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (colourType !== 6) throw new Error('input colour type is not 6');
      if (data[12] !== 0) throw new Error('interlaced input');
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  // prev is a VIEW into rgba: each row's region is distinct and persists,
  // so no per-row copy is needed (unfilter only reads prev, never writes it).
  let prev: Uint8Array = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    unfilter(f, row, prev, out, 4);
    prev = out;
  }
  return { width, height, rgba };
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
function unfilter(f: number, row: Uint8Array, prev: Uint8Array, out: Uint8Array, bpp: number): void {
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    let v = row[i];
    if (f === 1) v = (v + a) & 0xff;
    else if (f === 2) v = (v + b) & 0xff;
    else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
    else if (f === 4) v = (v + paeth(a, b, c)) & 0xff;
    out[i] = v;
  }
}

// ---------- PNG filters (forward) ----------
function filterRow(f: number, row: Uint8Array, prev: Uint8Array, out: Uint8Array, bpp: number): void {
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    let p = 0;
    if (f === 1) p = a;
    else if (f === 2) p = b;
    else if (f === 3) p = (a + b) >> 1;
    else if (f === 4) p = paeth(a, b, c);
    out[i] = (row[i] - p) & 0xff;
  }
}
// Sum of absolute values of the filtered bytes as signed bytes.
function filterCost(filtered: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < filtered.length; i++) {
    const v = filtered[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------- PNG encode ----------
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function encodePng(width: number, height: number, colourType: number, plte: Uint8Array | null, trns: Uint8Array | null, idat: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = colourType;
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const parts: Uint8Array[] = [sig, chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---------- Colour-type reduction ----------
// Returns the sample rows (one byte per sample), bytes-per-pixel, colour type,
// and optional PLTE / tRNS payloads.
interface Reduced { samples: Uint8Array; bpp: number; colourType: number; plte: Uint8Array | null; trns: Uint8Array | null }
function reduce(rgba: Uint8Array, width: number, height: number): Reduced {
  const n = width * height;
  const uniq = new Map<number, number>();
  let grey = true;
  let opaque = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    uniq.set(key, (uniq.get(key) ?? 0) + 1);
  }
  // Grey first: for a grey image the sample IS the value, so filters see the
  // true smoothness. A palette ordered by frequency would scramble it.
  if (grey && opaque) {
    const samples = new Uint8Array(n);
    for (let p = 0; p < n; p++) samples[p] = rgba[p * 4];
    return { samples, bpp: 1, colourType: 0, plte: null, trns: null };
  }
  if (grey) {
    const samples = new Uint8Array(n * 2);
    for (let p = 0; p < n; p++) {
      samples[p * 2] = rgba[p * 4];
      samples[p * 2 + 1] = rgba[p * 4 + 3];
    }
    return { samples, bpp: 2, colourType: 4, plte: null, trns: null };
  }
  // Palette when at most 256 distinct RGBA colours. Order entries by
  // luminance so neighbouring colours get neighbouring indices (filters
  // then see small residuals on smooth areas).
  if (uniq.size <= 256) {
    const lum = (key: number): number => {
      const r = (key >>> 24) & 0xff, g = (key >>> 16) & 0xff, b = (key >>> 8) & 0xff;
      return (r * 299 + g * 587 + b * 114) / 1000;
    };
    const order = [...uniq.entries()].sort((x, y) => lum(x[0]) - lum(y[0]));
    const index = new Map<number, number>();
    const plte = new Uint8Array(order.length * 3);
    const trns = new Uint8Array(order.length);
    let needTrns = false;
    for (let k = 0; k < order.length; k++) {
      const key = order[k][0];
      index.set(key, k);
      plte[k * 3] = (key >>> 24) & 0xff;
      plte[k * 3 + 1] = (key >>> 16) & 0xff;
      plte[k * 3 + 2] = (key >>> 8) & 0xff;
      trns[k] = key & 0xff;
      if ((key & 0xff) !== 255) needTrns = true;
    }
    // tRNS may be trimmed to the last non-opaque entry.
    let trnsOut: Uint8Array | null = null;
    if (needTrns) {
      let last = order.length - 1;
      while (last > 0 && trns[last] === 255) last--;
      trnsOut = trns.subarray(0, last + 1);
    }
    const samples = new Uint8Array(n);
    for (let p = 0; p < n; p++) {
      const i = p * 4;
      const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
      samples[p] = index.get(key)!;
    }
    return { samples, bpp: 1, colourType: 3, plte, trns: trnsOut };
  }
  if (opaque) {
    const samples = new Uint8Array(n * 3);
    for (let p = 0; p < n; p++) {
      samples[p * 3] = rgba[p * 4];
      samples[p * 3 + 1] = rgba[p * 4 + 1];
      samples[p * 3 + 2] = rgba[p * 4 + 2];
    }
    return { samples, bpp: 3, colourType: 2, plte: null, trns: null };
  }
  return { samples: rgba, bpp: 4, colourType: 6, plte: null, trns: null };
}

const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];

function lenCode(len) {
  for (let i = 28; i >= 0; i--) if (len >= LEN_BASE[i]) return [257 + i, LEN_EXTRA[i], len - LEN_BASE[i]];
  return [257, 0, 0];
}
// Fixed Huffman code length for one literal/length symbol.
function fixedLitLen(sym) {
  if (sym <= 143) return 8;
  if (sym <= 255) return 9;
  if (sym <= 279) return 7;
  return 8;
}
function distCode(dist) {
  for (let i = 29; i >= 0; i--) if (dist >= DIST_BASE[i]) return [i, DIST_EXTRA[i], dist - DIST_BASE[i]];
  return [0, 0, 0];
}

function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const lens = new Int32Array(n);
  const nodes = [];
  for (let s = 0; s < n; s++) if (freqs[s] > 0) nodes.push({ w: freqs[s], sym: s, left: -1, right: -1 });
  if (nodes.length === 0) return lens;
  if (nodes.length === 1) { lens[nodes[0].sym] = 1; return lens; }
  const heap = nodes.map((_, i) => i);
  const wOf = (i) => nodes[i].w;
  const heapify = () => {
    for (let i = (heap.length >> 1) - 1; i >= 0; i--) {
      let j = i;
      for (;;) {
        const l = j * 2 + 1, r = l + 1; let m = j;
        if (l < heap.length && wOf(heap[l]) < wOf(heap[m])) m = l;
        if (r < heap.length && wOf(heap[r]) < wOf(heap[m])) m = r;
        if (m === j) break;
        const t = heap[j]; heap[j] = heap[m]; heap[m] = t; j = m;
      }
    }
  };
  heapify();
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let j = 0;
      for (;;) {
        const l = j * 2 + 1, r = l + 1; let m = j;
        if (l < heap.length && wOf(heap[l]) < wOf(heap[m])) m = l;
        if (r < heap.length && wOf(heap[r]) < wOf(heap[m])) m = r;
        if (m === j) break;
        const t = heap[j]; heap[j] = heap[m]; heap[m] = t; j = m;
      }
    }
    return top;
  };
  const push = (idx) => {
    heap.push(idx);
    let j = heap.length - 1;
    while (j > 0) {
      const p = (j - 1) >> 1;
      if (wOf(heap[p]) <= wOf(heap[j])) break;
      const t = heap[j]; heap[j] = heap[p]; heap[p] = t; j = p;
    }
  };
  while (heap.length > 1) {
    const a = pop(), b = pop();
    const ni = nodes.length;
    nodes.push({ w: nodes[a].w + nodes[b].w, sym: -1, left: a, right: b });
    push(ni);
  }
  const root = heap[0];
  const stack = [[root, 0]];
  const initLens = new Int32Array(n);
  while (stack.length) {
    const [idx, d] = stack.pop();
    const nd = nodes[idx];
    if (nd.sym >= 0) initLens[nd.sym] = d;
    else { stack.push([nd.left, d + 1]); stack.push([nd.right, d + 1]); }
  }
  // bl_count from initial depths, clamped to maxLen (zlib gen_bitlen style:
  // overlong codes are folded into bl[maxLen]).
  const bl = new Int32Array(maxLen + 2);
  for (let s = 0; s < n; s++) {
    if (initLens[s] > 0) bl[Math.min(initLens[s], maxLen)]++;
  }
  // Kraft sum of the clamped counts. Each move-down step reduces Kraft by
  // exactly 1, so loop until Kraft == 2^maxLen (not just until the overflow
  // count hits 0 -- the excess depends on how deep the overlong codes are,
  // and overflow/2 steps can under-correct).
  let kraft = 0;
  for (let len = 1; len <= maxLen; len++) kraft += bl[len] << (maxLen - len);
  const full = 1 << maxLen;
  let guard = 0;
  while (kraft > full && guard++ < 100000) {
    let bits = maxLen - 1;
    while (bits >= 1 && bl[bits] === 0) bits--;
    if (bits < 1 || bl[maxLen] === 0) break;
    bl[bits]--;
    bl[bits + 1] += 2;
    bl[maxLen]--;
    kraft -= 1;
  }
  // Reassign lengths to symbols by decreasing frequency (most frequent -> shortest).
  const order = [];
  for (let s = 0; s < n; s++) if (freqs[s] > 0) order.push(s);
  order.sort((a, b) => freqs[b] - freqs[a]);
  let oi = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let k = 0; k < bl[len]; k++) {
      if (oi < order.length) lens[order[oi++]] = len;
    }
  }
  return lens;
}
function canonicalCodes(lens) {
  const n = lens.length;
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const codes = new Int32Array(n);
  let code = 0;
  const nextCode = new Int32Array(16);
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let s = 0; s < n; s++) {
    const len = lens[s];
    if (len > 0) { codes[s] = nextCode[len]; nextCode[len]++; }
  }
  return { codes, lens };
}
function fixedLitLens() {
  const l = new Int32Array(288);
  for (let s = 0; s <= 143; s++) l[s] = 8;
  for (let s = 144; s <= 255; s++) l[s] = 9;
  for (let s = 256; s <= 279; s++) l[s] = 7;
  for (let s = 280; s <= 287; s++) l[s] = 8;
  return l;
}
function fixedDistLens() {
  const l = new Int32Array(30);
  for (let s = 0; s < 30; s++) l[s] = 5;
  return l;
}
function tokenFreqs(tokens) {
  const lf = new Int32Array(288);
  const df = new Int32Array(30);
  for (const t of tokens) {
    if (t.lit !== undefined) lf[t.lit]++;
    else {
      const [lc] = lenCode(t.len);
      const [dc] = distCode(t.dist);
      lf[lc]++; df[dc]++;
    }
  }
  lf[256]++; // end of block
  return { lf, df };
}
// Precomputed fixed-Huffman match costs, so the hot loop never scans the
// length/distance code tables: LEN_COST_F[L] = fixed cost of a length-L
// match, DIST_COST_F[D] = fixed cost of a distance-D match.
const LEN_COST_F = (() => {
  const t = new Float64Array(259);
  for (let L = 3; L <= 258; L++) { const [lc, le] = lenCode(L); t[L] = fixedLitLen(lc) + le; }
  return t;
})();
const DIST_COST_F = (() => {
  const t = new Float64Array(32769);
  for (let D = 1; D <= 32768; D++) { const [dc, de] = distCode(D); t[D] = 5 + de; }
  return t;
})();
function findMatches(data, maxChain = 64) {
  const n = data.length;
  const HASH_BITS = 18;
  const HASH_SIZE = 1 << HASH_BITS;
  const HASH_MASK = HASH_SIZE - 1;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  // Up to 3 candidates per position: [len0,dist0, len1,dist1, len2,dist2]
  // cand 0 = longest, cand 1 = closest (min dist), cand 2 = cheapest by fixed cost.
  const candLen = new Uint16Array(n * 3);
  const candDist = new Int32Array(n * 3);
  for (let i = 0; i < n; i++) {
    if (i + 3 > n) break;
    const h = (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK);
    let cand = head[h];
    let bl = 0, bd = 0;       // longest
    let cd = 0, cl = 0;       // closest (min dist, len>=3)
    let bc = Infinity, bl2 = 0, bd2 = 0; // cheapest
    let steps = 0;
    while (cand >= 0 && steps < maxChain) {
      const dist = i - cand;
      if (dist > 32768) break;
      // zlib-style pruning: the chain is walked most-recent first, so a
      // later candidate has a larger distance. It can only matter if it
      // beats the current longest bl — and it beats bl only if it matches
      // at byte bl. If it does not, its length is <= bl at a larger dist,
      // so it is dominated for longest and (up to a 1-bit fixed-Huffman
      // edge case) for cheapest; skip the full compare. Only ~10-17% of
      // candidates pass this check, so most full compares are skipped.
      if (bl > 0 && data[cand + bl] !== data[i + bl]) { cand = prev[cand]; steps++; continue; }
      let len = 0;
      const maxLen = Math.min(258, n - i);
      while (len + 4 <= maxLen) {
        const a = (data[cand + len] | (data[cand + len + 1] << 8) | (data[cand + len + 2] << 16) | (data[cand + len + 3] << 24)) >>> 0;
        const b = (data[i + len] | (data[i + len + 1] << 8) | (data[i + len + 2] << 16) | (data[i + len + 3] << 24)) >>> 0;
        if (a !== b) break;
        len += 4;
      }
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
      if (len >= 3) {
        if (len > bl) { bl = len; bd = dist; }
        if (cd === 0 || dist < cd) { cd = dist; cl = len; }
        const c = LEN_COST_F[len] + DIST_COST_F[dist];
        if (c < bc) { bc = c; bl2 = len; bd2 = dist; }
        if (len >= 64) break; // long enough: stop searching this chain
      }
      cand = prev[cand];
      steps++;
    }
    const o = i * 3;
    candLen[o] = bl; candDist[o] = bd;
    candLen[o + 1] = cl; candDist[o + 1] = cd;
    candLen[o + 2] = bl2; candDist[o + 2] = bd2;
    prev[i] = head[h];
    head[h] = i;
  }
  return { candLen, candDist };
}
function optimalParse(data, candLen, candDist, litLens, distLens) {
  const n = data.length;
  const INF = 1e18;
  const cost = new Float64Array(n + 1).fill(INF);
  const choice = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  // Precompute match costs: lenCost[L] for L=3..258, distCost[D] for D=1..32768.
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const [lc, le] = lenCode(L);
    lenCost[L] = litLens[lc] + le;
  }
  const distCost = new Float64Array(32769);
  for (let D = 1; D <= 32768; D++) {
    const [dc, de] = distCode(D);
    distCost[D] = distLens[dc] + de;
  }
  // Precompute candidate-length lists for each possible max length (3..258).
  // candLensFor[ml] = Int32Array of candidate lengths (ml + code-boundary lengths).
  if (!optimalParse._candCache) {
    const cache = new Array(259);
    for (let ml = 3; ml <= 258; ml++) {
      const out = [ml];
      const topCode = lenCode(ml)[0] - 257;
      for (let c = topCode - 1; c >= 0; c--) {
        const L = Math.min(LEN_MAX_FOR_CODE[c], ml - 1);
        if (L >= 3 && L < out[out.length - 1]) out.push(L);
      }
      cache[ml] = Int32Array.from(out);
    }
    optimalParse._candCache = cache;
  }
  const candCache = optimalParse._candCache;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    // (No INF check: the literal transition from i-1 always sets cost[i],
    // so cost[i] is finite here by induction from cost[0] = 0.)
    const lc = c + litLens[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choice[i + 1] = 0; }
    const o = i * 3;
    for (let k = 0; k < 3; k++) {
      const ml = candLen[o + k];
      if (ml < 3) continue;
      const d = candDist[o + k];
      if (k > 0 && ml === candLen[o] && d === candDist[o]) continue;
      if (k === 2 && ml === candLen[o + 1] && d === candDist[o + 1]) continue;
      const base = c + distCost[d];
      const lens = candCache[ml];
      for (let j = 0; j < lens.length; j++) {
        const L = lens[j];
        const mc = base + lenCost[L];
        if (mc < cost[i + L]) { cost[i + L] = mc; choice[i + L] = L; choiceDist[i + L] = d; }
      }
    }
  }
  const tokens = [];
  let i = n;
  while (i > 0) {
    const L = choice[i];
    if (L === 0) { tokens.push({ lit: data[i - 1] }); i -= 1; }
    else { tokens.push({ len: L, dist: choiceDist[i] }); i -= L; }
  }
  tokens.reverse();
  return { tokens, bits: cost[n] };
}
class BitWriter {
  constructor() { this.bytes = []; this.bitbuf = 0; this.bitcnt = 0; }
  writeBits(val, len) {
    this.bitbuf |= (val & ((len === 32 ? 0xffffffff : (1 << len) - 1))) << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) { this.bytes.push(this.bitbuf & 0xff); this.bitbuf >>>= 8; this.bitcnt -= 8; }
  }
  writeCode(code, len) {
    let rev = 0;
    for (let k = 0; k < len; k++) rev = (rev << 1) | ((code >> k) & 1);
    this.writeBits(rev, len);
  }
  finish() {
    if (this.bitcnt > 0) this.bytes.push(this.bitbuf & 0xff);
    return Uint8Array.from(this.bytes);
  }
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function writeDynamicBlock(tokens, litLens, distLens) {
  // Trim trailing zero lengths.
  let hlit = 286; while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  // Build the code-length sequence (litLens[0..hlit) then distLens[0..hdist)).
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLens[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLens[i]);
  // RLE-encode the sequence into (symbol, extra, count) triples.
  const clFreq = new Int32Array(19);
  const triples = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); triples.push([18, take - 11, 7]); clFreq[18]++; r -= take; }
      if (r >= 3) { triples.push([17, r - 3, 3]); clFreq[17]++; r = 0; }
      while (r > 0) { triples.push([0, 0, 0]); clFreq[0]++; r--; }
    } else {
      triples.push([v, 0, 0]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); triples.push([16, take - 3, 2]); clFreq[16]++; r -= take; }
      while (r > 0) { triples.push([v, 0, 0]); clFreq[v]++; r--; }
    }
    i += run;
  }
  const clLens = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  const w = new BitWriter();
  w.writeBits(1, 1); // BFINAL
  w.writeBits(2, 2); // BTYPE = 10 dynamic
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clLens[CL_ORDER[k]], 3);
  for (const [sym, extra, ebits] of triples) {
    const [code, len] = [clCodes.codes[sym], clLens[sym]];
    w.writeCode(code, len);
    if (ebits) w.writeBits(extra, ebits);
  }
  for (const t of tokens) {
    if (t.lit !== undefined) {
      w.writeCode(litCodes.codes[t.lit], litLens[t.lit]);
    } else {
      const [lc, le, lv] = lenCode(t.len);
      w.writeCode(litCodes.codes[lc], litLens[lc]);
      if (le) w.writeBits(lv, le);
      const [dc, de, dv] = distCode(t.dist);
      w.writeCode(distCodes.codes[dc], distLens[dc]);
      if (de) w.writeBits(dv, de);
    }
  }
  w.writeCode(litCodes.codes[256], litLens[256]);
  return w.finish();
}
function deflateOptimalRaw(data) {
  const iters = 2;
  const { candLen, candDist } = findMatches(data, 64);
  let litLens = fixedLitLens();
  let distLens = fixedDistLens();
  let tokens = null;
  for (let it = 0; it < iters; it++) {
    const r = optimalParse(data, candLen, candDist, litLens, distLens);
    tokens = r.tokens;
    const { lf, df } = tokenFreqs(tokens);
    litLens = huffmanLengths(lf, 15);
    distLens = huffmanLengths(df, 15);
  }
  // Final parse with the last Huffman lengths, then write.
  const r = optimalParse(data, candLen, candDist, litLens, distLens);
  tokens = r.tokens;
  const { lf, df } = tokenFreqs(tokens);
  litLens = huffmanLengths(lf, 15);
  distLens = huffmanLengths(df, 15);
  const raw = writeDynamicBlock(tokens, litLens, distLens);
  return raw;
}


// Wrap a raw deflate stream in a zlib stream (header 0x78 0x9C + Adler-32).
function wrapZlib(rawDeflate, original) {
  const out = new Uint8Array(2 + rawDeflate.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(rawDeflate, 2);
  let a = 1, b = 0;
  for (let i = 0; i < original.length;) {
    const end = Math.min(original.length, i + 5552);
    for (; i < end; i++) { a += original[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  const v = new DataView(out.buffer);
  v.setUint32(2 + rawDeflate.length, adler);
  return out;
}

const LEN_MAX_FOR_CODE = (() => {
  const a = new Int32Array(29);
  for (let c = 0; c < 29; c++) {
    const base = LEN_BASE[c], extra = LEN_EXTRA[c];
    a[c] = c === 28 ? 258 : base + (1 << extra) - 1;
  }
  return a;
})();

function candLengths(ml) {
  const out = [ml];
  const topCode = lenCode(ml)[0] - 257;
  for (let c = topCode - 1; c >= 0; c--) {
    const L = Math.min(LEN_MAX_FOR_CODE[c], ml - 1);
    if (L >= 3 && L < out[out.length - 1]) out.push(L);
  }
  return out;
}

// ---------- Per-image compression ----------
// Cost functions for per-row greedy filter choice.
function costAbs(f: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < f.length; i++) { const v = f[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function costEnt(f: Uint8Array): number {
  const h = new Uint32Array(256);
  for (let i = 0; i < f.length; i++) h[f[i]]++;
  let e = 0;
  for (let k = 0; k < 256; k++) if (h[k]) { const p = h[k] / f.length; e -= p * Math.log2(p); }
  return e * f.length;
}
// Build the filtered raw scanlines for one strategy.
// strategy: 0..4 = fixed filter; 5 = greedy min-sum; 6 = greedy min-entropy; 7 = greedy brute-zlib.
function buildFiltered(samples: Uint8Array, width: number, height: number, bpp: number, strategy: number): Uint8Array {
  const rowBytes = width * bpp;
  const raw = new Uint8Array(height * (rowBytes + 1));
  const prev = new Uint8Array(rowBytes);
  const cand = new Uint8Array(rowBytes);
  const tmp = new Uint8Array(rowBytes + 1);
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    let f = strategy;
    if (strategy >= 5) {
      let bf = 0;
      let bc = Infinity;
      for (let g = 0; g <= 4; g++) {
        filterRow(g, row, prev, cand, bpp);
        let c: number;
        if (strategy === 5) c = costAbs(cand);
        else if (strategy === 6) c = costEnt(cand);
        else {
          tmp[0] = g; tmp.set(cand, 1);
          c = deflateSync(tmp, { level: 1 }).length;
        }
        if (c < bc) { bc = c; bf = g; }
      }
      f = bf;
    }
    raw[y * (rowBytes + 1)] = f;
    filterRow(f, row, prev, cand, bpp);
    raw.set(cand, y * (rowBytes + 1) + 1);
    prev.set(row);
  }
  return raw;
}
function compressOne(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const red = reduce(rgba, width, height);
  // Try the filter strategies, compress each with zlib level 9, keep the best.
  // Strategies tried: 0 = fixed None, 6 = greedy min-entropy, 7 = greedy
  // brute-zlib. Fixed Up (2) and fixed Paeth (4) never won on the practice
  // set — on flat images fixed None wins by 10-29%, on rich images the
  // optimal parse wins — so they are dropped to save two zlib-9 passes.
  let best: Uint8Array | null = null;
  let bestRaw: Uint8Array | null = null;
  for (const s of [0, 6, 7]) {
    const raw = buildFiltered(red.samples, width, height, red.bpp, s);
    const z = deflateSync(raw, { level: 9, memLevel: 9 });
    if (best === null || z.length < best.length) { best = z; bestRaw = raw; }
  }
  // (The Z_FILTERED retry was dropped: on the practice set it won on 2/8
  // images but the optimal parse won there too, so it never changed the
  // final output — it only cost a zlib-9 pass.)
  // Optimal-parsing deflate on the same raw buffer; keep whichever is smaller.
  // Safety: verify the optimal stream round-trips to the raw buffer first.
  try {
    const opt = deflateOptimalRaw(bestRaw!);
    const wrapped = wrapZlib(opt, bestRaw!);
    if (wrapped.length < best!.length) {
      const back = inflateSync(wrapped);
      if (back.length === bestRaw!.length && Buffer.compare(Buffer.from(back), Buffer.from(bestRaw!)) === 0) {
        best = wrapped;
      }
    }
  } catch (e) {
    // Fall back to zlib on any optimal-parser failure.
  }
  return encodePng(width, height, red.colourType, red.plte, red.trns, best!);
}

// ---------- Main ----------
for (const id of readdirSync(IN_DIR).sort()) {
  const src = join(IN_DIR, id, 'image.png');
  const { width, height, rgba } = decodePng(readFileSync(src));
  const out = compressOne(rgba, width, height);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), out);
}
