// Report digest primitives: canonical input serialization and a
// synchronous pure-TypeScript SHA-256 (P051-T006; streaming
// rewrite FIX-T015 F3).
//
// The report's `inputDigest` (PROJECT_BOOK 7.3) must be computable
// synchronously inside the core, including in a Web Worker: Node's
// crypto module is unavailable there and SubtleCrypto is async, so
// this module implements SHA-256 (FIPS 180-4) directly. It is a
// real SHA-256, not a substitute hash: the test suite pins it
// against the published FIPS vectors and cross-checks it against
// node:crypto on Unicode text and on real canonical inputs.
//
// Streaming (FIX-T015 F3; string emission FIX-T016 R1): the
// digest is computed incrementally. `Sha256` consumes byte
// chunks through a fixed 64-byte block buffer, the UTF-8
// encoder below feeds it from a fixed-size scratch buffer, and
// `computeInputDigest` emits the canonical serialization token
// by token (one bar at a time) instead of materializing the
// canonical string, its UTF-8 byte array, and a padded copy.
// String tokens are emitted through a streaming JSON escaper
// (emitJsonString below): characters are escaped one at a time
// into a bounded buffer, never through a whole-token
// JSON.stringify, so an escape-heavy label of any size — a
// programmatic 96 MiB control-character timeframe escapes to
// 576 MiB, past the maximum JS string length — streams in the
// same constant transient instead of throwing RangeError
// (re-confirmation P2 R1). Digest transient memory is
// therefore a small constant (block buffer + encoder scratch +
// escape buffer, under 64 KiB) regardless of input size or
// label content — previously a 64 MiB timeframe label expanded
// into a ~512 MB JS number[] and a legal 500,000-bar Worker
// analysis aborted a 512 MiB heap on digest transients alone.
// The digest VALUE is unchanged: the streamed bytes are
// exactly the UTF-8 encoding of `canonicalInputJson(input)`, so
// every pinned inputSha (WM fixtures included) is preserved.
//
// Canonical form: `canonicalInputJson` serializes the *parsed core*
// input (epoch-millisecond numbers) with a fixed key order built
// field by field, so the digest depends only on input values, never
// on object key insertion order or on which timezone spelling a raw
// ISO string used. Array order is preserved because it is semantic
// (series order, bar order, indicator order, required order). An
// absent `minHistoryBars` is omitted; a present one is included, so
// declaring one changes the digest. Numbers serialize with
// JSON.stringify semantics (shortest round-trip; -0 becomes 0).
// Precondition: a validated WarmupInput (finite closes, integer
// times) — validateInput guarantees this before the core runs.
//
// Determinism: same parsed input -> same canonical bytes -> same
// digest, in every environment. The digest is lowercase hex, 64
// characters.
//
// Report *export* serialization (`exportReport(report) -> JSON`,
// PROJECT_BOOK 7.2) belongs to T007 (I/O); this module owns only the
// digest half of report assembly so T007 can build on it.

import type { WarmupInput } from "./types";

// ---------------------------------------------------------------------------
// SHA-256 (FIPS 180-4), incremental. All arithmetic is modulo 2^32;
// sums of up to five 32-bit words stay exact in a double, and
// `>>> 0` reduces them. `update` accepts arbitrarily sized chunks
// and retains only one partial 64-byte block between calls.
// ---------------------------------------------------------------------------

const K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/**
 * Incremental SHA-256 (FIX-T015 F3). Feed bytes with `update` in
 * any chunking; `digestHex` applies the FIPS padding and returns
 * the 64-character lowercase hex digest. Retained state is one
 * 64-byte partial block plus the eight hash words — constant
 * memory for inputs of any size.
 */
export class Sha256 {
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;
  private readonly block = new Uint8Array(64);
  private blockLength = 0;
  private totalBytes = 0;
  private readonly w = new Array<number>(64).fill(0);

  /** Absorb one chunk of bytes (any length, including 0). */
  update(bytes: Uint8Array): void {
    this.totalBytes += bytes.length;
    let offset = 0;
    if (this.blockLength > 0) {
      const take = Math.min(64 - this.blockLength, bytes.length);
      this.block.set(bytes.subarray(0, take), this.blockLength);
      this.blockLength += take;
      offset += take;
      if (this.blockLength === 64) {
        this.compress(this.block, 0);
        this.blockLength = 0;
      }
    }
    while (offset + 64 <= bytes.length) {
      this.compress(bytes, offset);
      offset += 64;
    }
    if (offset < bytes.length) {
      this.block.set(bytes.subarray(offset), 0);
      this.blockLength = bytes.length - offset;
    }
  }

  /** Finalize and return the hex digest. The instance is not reusable afterwards. */
  digestHex(): string {
    const bitLength = this.totalBytes * 8;
    // Padding: 0x80, zeros to 56 mod 64, then the 64-bit
    // big-endian bit length. Built in a scratch of at most two
    // blocks and fed through the same block machinery.
    const padLength = this.blockLength < 56 ? 56 - this.blockLength : 120 - this.blockLength;
    const tail = new Uint8Array(padLength + 8);
    tail[0] = 0x80;
    const lenHi = Math.floor(bitLength / 0x100000000);
    const lenLo = bitLength % 0x100000000;
    const o = padLength;
    tail[o] = (lenHi >>> 24) & 0xff;
    tail[o + 1] = (lenHi >>> 16) & 0xff;
    tail[o + 2] = (lenHi >>> 8) & 0xff;
    tail[o + 3] = lenHi & 0xff;
    tail[o + 4] = (lenLo >>> 24) & 0xff;
    tail[o + 5] = (lenLo >>> 16) & 0xff;
    tail[o + 6] = (lenLo >>> 8) & 0xff;
    tail[o + 7] = lenLo & 0xff;
    // Feed the tail without disturbing totalBytes bookkeeping
    // (update() would count the padding bytes).
    let offset = 0;
    const take = Math.min(64 - this.blockLength, tail.length);
    this.block.set(tail.subarray(0, take), this.blockLength);
    offset += take;
    this.compress(this.block, 0);
    if (offset < tail.length) {
      this.block.fill(0);
      this.block.set(tail.subarray(offset), 0);
      this.compress(this.block, 0);
    }
    return [this.h0, this.h1, this.h2, this.h3, this.h4, this.h5, this.h6, this.h7]
      .map((x) => x.toString(16).padStart(8, "0"))
      .join("");
  }

  /** Compress the 64-byte block starting at `offset` in `bytes`. */
  private compress(bytes: Uint8Array, offset: number): void {
    const w = this.w;
    for (let t = 0; t < 16; t += 1) {
      const o = offset + t * 4;
      w[t] =
        (((bytes[o] as number) << 24) |
          ((bytes[o + 1] as number) << 16) |
          ((bytes[o + 2] as number) << 8) |
          (bytes[o + 3] as number)) >>>
        0;
    }
    for (let t = 16; t < 64; t += 1) {
      const x = w[t - 15] as number;
      const y = w[t - 2] as number;
      const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
      const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0;
      w[t] = ((w[t - 16] as number) + s0 + (w[t - 7] as number) + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;
    for (let t = 0; t < 64; t += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + (K[t] as number) + (w[t] as number)) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }
}

// ---------------------------------------------------------------------------
// Streaming UTF-8 encoding (manual, so the digest does not depend
// on any host global). Lone surrogates encode as U+FFFD, matching
// TextEncoder. Text is consumed in slices through a fixed scratch
// buffer; a surrogate pair split across slices is carried over,
// so arbitrarily long strings encode in constant memory.
// ---------------------------------------------------------------------------

const UTF8_SCRATCH_BYTES = 8192;

/**
 * Streaming UTF-8 encoder feeding one Sha256. The scratch buffer
 * persists across `write` calls, so token-at-a-time feeding (the
 * canonical emitter) does not allocate per token. A surrogate
 * pair split across internal slices — or across `write` calls —
 * is carried over, so arbitrarily long strings encode in
 * constant memory. Call `finish` to flush (a dangling high
 * surrogate at end of input encodes as U+FFFD, matching
 * TextEncoder).
 */
class Utf8EncoderStream {
  private readonly scratch = new Uint8Array(UTF8_SCRATCH_BYTES);
  private used = 0;
  private carry = "";

  constructor(private readonly sha: Sha256) {}

  write(text: string): void {
    let pending = this.carry + text;
    this.carry = "";
    // Hold back a trailing high surrogate: its pair may start the
    // next write, and codePointAt would misread it as lone.
    const lastUnit = pending.charCodeAt(pending.length - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      this.carry = pending.slice(-1);
      pending = pending.slice(0, -1);
    }
    for (let i = 0; i < pending.length; i += 1) {
      let cp = pending.codePointAt(i) as number;
      if (cp > 0xffff) i += 1; // consumed a surrogate pair
      if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd; // lone surrogate
      if (cp < 0x80) {
        this.pushByte(cp);
      } else if (cp < 0x800) {
        this.pushByte(0xc0 | (cp >> 6));
        this.pushByte(0x80 | (cp & 0x3f));
      } else if (cp < 0x10000) {
        this.pushByte(0xe0 | (cp >> 12));
        this.pushByte(0x80 | ((cp >> 6) & 0x3f));
        this.pushByte(0x80 | (cp & 0x3f));
      } else {
        this.pushByte(0xf0 | (cp >> 18));
        this.pushByte(0x80 | ((cp >> 12) & 0x3f));
        this.pushByte(0x80 | ((cp >> 6) & 0x3f));
        this.pushByte(0x80 | (cp & 0x3f));
      }
    }
  }

  finish(): void {
    if (this.carry !== "") {
      // Dangling high surrogate: encode as U+FFFD.
      this.pushByte(0xef);
      this.pushByte(0xbf);
      this.pushByte(0xbd);
      this.carry = "";
    }
    this.flush();
  }

  private pushByte(byte: number): void {
    this.scratch[this.used] = byte;
    this.used += 1;
    if (this.used === UTF8_SCRATCH_BYTES) this.flush();
  }

  private flush(): void {
    if (this.used > 0) {
      this.sha.update(this.scratch.subarray(0, this.used));
      this.used = 0;
    }
  }
}

/** Feed the UTF-8 encoding of `text` into `sha`, in constant memory. */
function updateUtf8(sha: Sha256, text: string): void {
  const encoder = new Utf8EncoderStream(sha);
  encoder.write(text);
  encoder.finish();
}

/** SHA-256 of the UTF-8 encoding of `text`, as 64 lowercase hex chars. */
export function sha256Hex(text: string): string {
  const sha = new Sha256();
  updateUtf8(sha, text);
  return sha.digestHex();
}

// ---------------------------------------------------------------------------
// Canonical input serialization + digest.
//
// The canonical bytes are emitted token by token through a sink:
// `computeInputDigest` streams them into the SHA-256 (constant
// memory), while `canonicalInputJson` collects them into the
// string its contract returns. Number tokens go through
// JSON.stringify (bounded length; shortest round-trip, -0 as 0,
// non-finite as null). String tokens go through the streaming
// escaper below, whose output is byte-identical to
// JSON.stringify(value) — the emitted bytes are therefore
// exactly JSON.stringify of the canonical object, while no
// string token is ever materialized whole (FIX-T016 R1).
// ---------------------------------------------------------------------------

type CanonicalSink = (chunk: string) => void;

/** Flush threshold for the streaming JSON string escaper. */
const JSON_ESCAPE_FLUSH_CHARS = 8192;

/**
 * Emit `value` as a JSON string token, byte-identical to
 * JSON.stringify(value), in bounded chunks (FIX-T016 R1).
 * Escaping follows ECMA-262 QuoteJSONString as implemented by
 * JSON.stringify: `"` and `\` are backslash-escaped; U+0008,
 * U+0009, U+000A, U+000C, U+000D use the short escapes \b \t
 * \n \f \r; other C0 controls use \u00XX (lowercase hex); lone
 * surrogates use \uXXXX (well-formed JSON.stringify); valid
 * surrogate pairs and every other code unit pass through raw.
 * Unescaped runs are sliced in bounded pieces and escapes are
 * accumulated into a bounded buffer, so the emitted chunks —
 * and therefore the digest transient — stay constant-size for
 * a label of any length or escape density.
 */
function emitJsonString(value: string, emit: CanonicalSink): void {
  let buf = '"';
  const push = (s: string): void => {
    buf += s;
    if (buf.length >= JSON_ESCAPE_FLUSH_CHARS) {
      emit(buf);
      buf = "";
    }
  };
  let runStart = 0;
  const flushRun = (end: number): void => {
    let s = runStart;
    while (s < end) {
      const take = Math.min(JSON_ESCAPE_FLUSH_CHARS, end - s);
      push(value.slice(s, s + take));
      s += take;
    }
  };
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    let escape: string | null = null;
    if (code === 0x22) escape = '\\"';
    else if (code === 0x5c) escape = "\\\\";
    else if (code === 0x08) escape = "\\b";
    else if (code === 0x09) escape = "\\t";
    else if (code === 0x0a) escape = "\\n";
    else if (code === 0x0c) escape = "\\f";
    else if (code === 0x0d) escape = "\\r";
    else if (code < 0x20) escape = `\\u${code.toString(16).padStart(4, "0")}`;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1; // valid surrogate pair: passes through raw
        continue;
      }
      escape = `\\u${code.toString(16)}`; // lone high surrogate
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      escape = `\\u${code.toString(16)}`; // lone low surrogate
    }
    if (escape !== null) {
      flushRun(i);
      push(escape);
      runStart = i + 1;
    }
  }
  flushRun(value.length);
  push('"');
  if (buf !== "") emit(buf);
}

function emitCanonicalInput(input: WarmupInput, emit: CanonicalSink): void {
  const str = (value: string): void => emitJsonString(value, emit);
  const num = (value: number): void => emit(JSON.stringify(value));
  emit('{"schema":');
  str(input.schema);
  emit(',"baseSeriesId":');
  str(input.baseSeriesId);
  emit(',"evaluation":{"start":');
  num(input.evaluation.start);
  emit(',"end":');
  num(input.evaluation.end);
  emit('},"series":[');
  input.series.forEach((s, si) => {
    if (si > 0) emit(",");
    emit('{"id":');
    str(s.id);
    emit(',"timeframe":');
    str(s.timeframe);
    emit(',"bars":[');
    s.bars.forEach((b, bi) => {
      if (bi > 0) emit(",");
      emit('{"openAt":');
      num(b.openAt);
      emit(',"closeAt":');
      num(b.closeAt);
      emit(',"availableAt":');
      num(b.availableAt);
      emit(',"close":');
      num(b.close);
      emit("}");
    });
    emit("]}");
  });
  emit('],"indicators":[');
  input.indicators.forEach((n, ni) => {
    if (ni > 0) emit(",");
    emit('{"id":');
    str(n.id);
    emit(',"kind":');
    str(n.kind);
    emit(',"input":');
    if (n.input.type === "field") {
      emit('{"type":"field","seriesId":');
      str(n.input.seriesId);
      emit(',"field":');
      str(n.input.field);
      emit("}");
    } else {
      emit('{"type":"indicator","nodeId":');
      str(n.input.nodeId);
      emit("}");
    }
    emit(',"period":');
    num(n.period);
    if (n.minHistoryBars !== undefined) {
      emit(',"minHistoryBars":');
      num(n.minHistoryBars);
    }
    emit("}");
  });
  emit('],"strategy":{"requiredIndicators":[');
  input.strategy.requiredIndicators.forEach((id, ri) => {
    if (ri > 0) emit(",");
    str(id);
  });
  emit('],"signalTiming":');
  str(input.strategy.signalTiming);
  emit(',"executionTiming":');
  str(input.strategy.executionTiming);
  emit("}}");
}

/**
 * Deterministic JSON serialization of a parsed WarmupInput: fixed
 * key order, semantic array order preserved, absent optional fields
 * omitted. Two inputs with equal values serialize identically
 * regardless of how their objects were constructed. This function
 * materializes the string its contract returns (precondition: a
 * validated input, whose labels are capped); the digest path
 * (computeInputDigest) streams the same bytes without
 * materializing them.
 */
export function canonicalInputJson(input: WarmupInput): string {
  const chunks: string[] = [];
  emitCanonicalInput(input, (chunk) => chunks.push(chunk));
  return chunks.join("");
}

/**
 * SHA-256 digest of the canonical input form (report
 * `inputDigest`), computed by streaming the canonical tokens
 * through the incremental hash — the canonical string, its
 * byte encoding, and any single string token are never
 * materialized (FIX-T015 F3, FIX-T016 R1), so digest transient
 * memory is a small constant at any input size and any label
 * content. The digest value is identical to
 * sha256Hex(canonicalInputJson(input)).
 */
export function computeInputDigest(input: WarmupInput): string {
  const sha = new Sha256();
  const encoder = new Utf8EncoderStream(sha);
  emitCanonicalInput(input, (chunk) => encoder.write(chunk));
  encoder.finish();
  return sha.digestHex();
}
