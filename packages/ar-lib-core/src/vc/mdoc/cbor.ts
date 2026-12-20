/**
 * Deterministic RFC 8949 CBOR Encoder & Decoder
 *
 * Pure TypeScript, zero-dependency implementation designed for Cloudflare Workers
 * and ISO/IEC 18013-5 (mso_mdoc) / RFC 9052 (COSE_Sign1) / OpenID4VP SessionTranscript.
 */

export class CborTag {
  constructor(
    public readonly tag: number,
    public readonly value: unknown
  ) {}
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

// ============================================================================
// Encoder (RFC 8949 §4.2 Deterministic Encoding)
// ============================================================================

class ByteWriter {
  private chunks: Uint8Array[] = [];
  private totalLength = 0;

  writeByte(b: number): void {
    this.chunks.push(new Uint8Array([b & 0xff]));
    this.totalLength += 1;
  }

  writeBytes(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.totalLength += bytes.length;
  }

  writeTypeAndArg(majorType: number, arg: number | bigint): void {
    const mt = (majorType & 0x07) << 5;
    const n = typeof arg === 'bigint' ? arg : BigInt(arg);
    if (n < 0n) {
      throw new Error(`CBOR argument must be non-negative, got ${n.toString()}`);
    }
    if (n < 24n) {
      this.writeByte(mt | Number(n));
    } else if (n <= 0xffn) {
      this.writeBytes(new Uint8Array([mt | 24, Number(n)]));
    } else if (n <= 0xffffn) {
      const v = Number(n);
      this.writeBytes(new Uint8Array([mt | 25, (v >> 8) & 0xff, v & 0xff]));
    } else if (n <= 0xffffffffn) {
      const v = Number(n);
      this.writeBytes(
        new Uint8Array([mt | 26, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff])
      );
    } else if (n <= 0xffffffffffffffffn) {
      const buf = new Uint8Array(9);
      buf[0] = mt | 27;
      const view = new DataView(buf.buffer);
      view.setBigUint64(1, n, false);
      this.writeBytes(buf);
    } else {
      throw new Error('CBOR integer exceeds uint64 range');
    }
  }

  toUint8Array(): Uint8Array {
    const out = new Uint8Array(this.totalLength);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

function encodeValue(w: ByteWriter, value: unknown): void {
  if (value === null) {
    w.writeByte(0xf6);
    return;
  }
  if (value === undefined) {
    w.writeByte(0xf7);
    return;
  }
  if (typeof value === 'boolean') {
    w.writeByte(value ? 0xf5 : 0xf4);
    return;
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      if (value >= 0) {
        w.writeTypeAndArg(0, value);
      } else {
        w.writeTypeAndArg(1, -1 - value);
      }
      return;
    }
    const buf = new Uint8Array(9);
    buf[0] = 0xfb; // float64
    new DataView(buf.buffer).setFloat64(1, value, false);
    w.writeBytes(buf);
    return;
  }
  if (typeof value === 'bigint') {
    if (value >= 0n) {
      w.writeTypeAndArg(0, value);
    } else {
      w.writeTypeAndArg(1, -1n - value);
    }
    return;
  }
  if (value instanceof Uint8Array) {
    w.writeTypeAndArg(2, value.length);
    w.writeBytes(value);
    return;
  }
  if (typeof value === 'string') {
    const utf8 = textEncoder.encode(value);
    w.writeTypeAndArg(3, utf8.length);
    w.writeBytes(utf8);
    return;
  }
  if (value instanceof CborTag) {
    w.writeTypeAndArg(6, value.tag);
    encodeValue(w, value.value);
    return;
  }
  if (Array.isArray(value)) {
    w.writeTypeAndArg(4, value.length);
    for (const item of value) {
      encodeValue(w, item);
    }
    return;
  }
  if (value instanceof Map) {
    const entries: Array<{ keyBytes: Uint8Array; valBytes: Uint8Array }> = [];
    for (const [k, v] of value.entries()) {
      if (v === undefined) continue;
      entries.push({ keyBytes: cborEncode(k), valBytes: cborEncode(v) });
    }
    // RFC 8949 §4.2.1 bytewise lexicographic key ordering
    entries.sort((a, b) => compareBytes(a.keyBytes, b.keyBytes));
    w.writeTypeAndArg(5, entries.length);
    for (const entry of entries) {
      w.writeBytes(entry.keyBytes);
      w.writeBytes(entry.valBytes);
    }
    return;
  }
  if (typeof value === 'object') {
    const entries: Array<{ keyBytes: Uint8Array; valBytes: Uint8Array }> = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      entries.push({ keyBytes: cborEncode(k), valBytes: cborEncode(v) });
    }
    entries.sort((a, b) => compareBytes(a.keyBytes, b.keyBytes));
    w.writeTypeAndArg(5, entries.length);
    for (const entry of entries) {
      w.writeBytes(entry.keyBytes);
      w.writeBytes(entry.valBytes);
    }
    return;
  }
  throw new Error(`Unsupported CBOR value type: ${typeof value}`);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

export function cborEncode(value: unknown): Uint8Array {
  const w = new ByteWriter();
  encodeValue(w, value);
  return w.toUint8Array();
}

// ============================================================================
// Decoder (RFC 8949)
// ============================================================================

const MAX_DEPTH = 32;

class ByteReader {
  offset = 0;
  private readonly view: DataView;

  constructor(private readonly data: Uint8Array) {
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  get remaining(): number {
    return this.data.length - this.offset;
  }

  readByte(): number {
    if (this.offset >= this.data.length) {
      throw new Error('Unexpected end of CBOR input');
    }
    return this.data[this.offset++];
  }

  readBytes(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.data.length) {
      throw new Error('Unexpected end of CBOR input');
    }
    const slice = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readArg(additionalInfo: number): number | bigint {
    if (additionalInfo < 24) return additionalInfo;
    if (additionalInfo === 24) return this.readByte();
    if (additionalInfo === 25) {
      if (this.remaining < 2) throw new Error('Unexpected end of CBOR uint16');
      const v = this.view.getUint16(this.offset, false);
      this.offset += 2;
      return v;
    }
    if (additionalInfo === 26) {
      if (this.remaining < 4) throw new Error('Unexpected end of CBOR uint32');
      const v = this.view.getUint32(this.offset, false);
      this.offset += 4;
      return v;
    }
    if (additionalInfo === 27) {
      if (this.remaining < 8) throw new Error('Unexpected end of CBOR uint64');
      const v = this.view.getBigUint64(this.offset, false);
      this.offset += 8;
      return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
    }
    throw new Error(`Invalid CBOR additional info: ${additionalInfo}`);
  }

  readFloat16(): number {
    if (this.remaining < 2) throw new Error('Unexpected end of CBOR float16');
    const half = this.view.getUint16(this.offset, false);
    this.offset += 2;
    const exp = (half >> 10) & 0x1f;
    const mant = half & 0x3ff;
    let val: number;
    if (exp === 0) val = mant * Math.pow(2, -24);
    else if (exp !== 31) val = (mant + 1024) * Math.pow(2, exp - 25);
    else val = mant === 0 ? Infinity : NaN;
    return half & 0x8000 ? -val : val;
  }

  readFloat32(): number {
    if (this.remaining < 4) throw new Error('Unexpected end of CBOR float32');
    const v = this.view.getFloat32(this.offset, false);
    this.offset += 4;
    return v;
  }

  readFloat64(): number {
    if (this.remaining < 8) throw new Error('Unexpected end of CBOR float64');
    const v = this.view.getFloat64(this.offset, false);
    this.offset += 8;
    return v;
  }
}

function decodeValue(r: ByteReader, depth: number): unknown {
  if (depth > MAX_DEPTH) {
    throw new Error('CBOR nesting depth exceeded');
  }
  const initial = r.readByte();
  const majorType = initial >> 5;
  const ai = initial & 0x1f;

  switch (majorType) {
    case 0: // unsigned int
      return r.readArg(ai);

    case 1: {
      // negative int
      const arg = r.readArg(ai);
      return typeof arg === 'bigint' ? -1n - arg : -1 - arg;
    }

    case 2: {
      // byte string
      if (ai === 31) {
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (r.remaining > 0 && r.readByte() !== 0xff) {
          r.offset -= 1;
          const chunk = decodeValue(r, depth + 1);
          if (!(chunk instanceof Uint8Array)) throw new Error('Expected bstr chunk');
          chunks.push(chunk);
          total += chunk.length;
        }
        const out = new Uint8Array(total);
        let pos = 0;
        for (const c of chunks) {
          out.set(c, pos);
          pos += c.length;
        }
        return out;
      }
      const len = Number(r.readArg(ai));
      return new Uint8Array(r.readBytes(len));
    }

    case 3: {
      // text string
      if (ai === 31) {
        let str = '';
        while (r.remaining > 0 && r.readByte() !== 0xff) {
          r.offset -= 1;
          const chunk = decodeValue(r, depth + 1);
          if (typeof chunk !== 'string') throw new Error('Expected tstr chunk');
          str += chunk;
        }
        return str;
      }
      const len = Number(r.readArg(ai));
      return textDecoder.decode(r.readBytes(len));
    }

    case 4: {
      // array
      const arr: unknown[] = [];
      if (ai === 31) {
        while (r.remaining > 0) {
          const next = r.readByte();
          if (next === 0xff) break;
          r.offset -= 1;
          arr.push(decodeValue(r, depth + 1));
        }
        return arr;
      }
      const len = Number(r.readArg(ai));
      for (let i = 0; i < len; i++) {
        arr.push(decodeValue(r, depth + 1));
      }
      return arr;
    }

    case 5: {
      // map (always decode as Map so integer/negative keys like COSE headers work cleanly)
      const map = new Map<unknown, unknown>();
      if (ai === 31) {
        while (r.remaining > 0) {
          const next = r.readByte();
          if (next === 0xff) break;
          r.offset -= 1;
          const k = decodeValue(r, depth + 1);
          const v = decodeValue(r, depth + 1);
          map.set(k, v);
        }
        return map;
      }
      const len = Number(r.readArg(ai));
      for (let i = 0; i < len; i++) {
        const k = decodeValue(r, depth + 1);
        const v = decodeValue(r, depth + 1);
        map.set(k, v);
      }
      return map;
    }

    case 6: {
      // tag
      const tag = Number(r.readArg(ai));
      const val = decodeValue(r, depth + 1);
      return new CborTag(tag, val);
    }

    case 7: {
      // simple / float
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22) return null;
      if (ai === 23) return undefined;
      if (ai === 25) return r.readFloat16();
      if (ai === 26) return r.readFloat32();
      if (ai === 27) return r.readFloat64();
      throw new Error(`Unsupported CBOR simple value: ${ai}`);
    }

    default:
      throw new Error(`Unknown CBOR major type: ${majorType}`);
  }
}

export function cborDecode(data: Uint8Array): unknown {
  const reader = new ByteReader(data);
  const value = decodeValue(reader, 0);
  if (reader.remaining !== 0) {
    throw new Error(`Trailing ${reader.remaining} bytes after CBOR value`);
  }
  return value;
}

/**
 * Helper to look up a key from either a decoded CBOR `Map` or a plain object.
 */
export function cborMapGet(map: unknown, key: unknown): unknown {
  if (map instanceof Map) {
    return map.get(key);
  }
  if (map && typeof map === 'object' && typeof key === 'string') {
    return (map as Record<string, unknown>)[key];
  }
  return undefined;
}
