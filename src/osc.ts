// Minimal OSC 1.0 codec (UDP) — enough for the Behringer X32/M32 OSC protocol.

export type OscArg =
  | { type: 'f'; value: number }
  | { type: 'i'; value: number }
  | { type: 's'; value: string }
  | { type: 'b'; value: Buffer }
  | { type: 'T' }
  | { type: 'F' }
  | { type: 'N' }
  | { type: 'I' };

export interface OscMessage {
  kind: 'message';
  address: string;
  args: OscArg[];
}

export interface OscBundle {
  kind: 'bundle';
  timetag: bigint;
  elements: OscPacket[];
}

export type OscPacket = OscMessage | OscBundle;

function pad4(n: number): number {
  return (n + 3) & ~3;
}

function encodeString(s: string): Buffer {
  const body = Buffer.from(s, 'utf8');
  const out = Buffer.alloc(pad4(body.length + 1)); // zero padded
  body.copy(out, 0);
  return out;
}

function readString(buf: Buffer, offset: number): { value: string; next: number } {
  let end = offset;
  while (end < buf.length && buf[end] !== 0) end++;
  if (end >= buf.length) throw new Error('OSC: unterminated string');
  const value = buf.toString('utf8', offset, end);
  return { value, next: offset + pad4(end - offset + 1) };
}

export function encodeMessage(address: string, args: OscArg[] = []): Buffer {
  if (!address.startsWith('/')) throw new Error("OSC address must start with '/': " + address);
  const parts: Buffer[] = [encodeString(address)];
  let tags = ',';
  const argBufs: Buffer[] = [];
  for (const a of args) {
    tags += a.type;
    switch (a.type) {
      case 'f': {
        const b = Buffer.alloc(4);
        b.writeFloatBE(a.value, 0);
        argBufs.push(b);
        break;
      }
      case 'i': {
        const b = Buffer.alloc(4);
        b.writeInt32BE(a.value | 0, 0);
        argBufs.push(b);
        break;
      }
      case 's':
        argBufs.push(encodeString(a.value));
        break;
      case 'b': {
        const len = Buffer.alloc(4);
        len.writeInt32BE(a.value.length, 0);
        const padded = Buffer.alloc(pad4(a.value.length));
        a.value.copy(padded);
        argBufs.push(len, padded);
        break;
      }
      default:
        break; // T F N I carry no data
    }
  }
  parts.push(encodeString(tags), ...argBufs);
  return Buffer.concat(parts);
}

export const f = (value: number): OscArg => ({ type: 'f', value });
export const i = (value: number): OscArg => ({ type: 'i', value });
export const s = (value: string): OscArg => ({ type: 's', value });

function decodeMessage(buf: Buffer): OscMessage {
  const addr = readString(buf, 0);
  if (!addr.value.startsWith('/')) throw new Error('OSC: bad address');
  const args: OscArg[] = [];
  if (addr.next >= buf.length) return { kind: 'message', address: addr.value, args };
  const tagStr = readString(buf, addr.next);
  let off = tagStr.next;
  const tags = tagStr.value.startsWith(',') ? tagStr.value.slice(1) : tagStr.value;
  for (const t of tags) {
    switch (t) {
      case 'f':
        args.push({ type: 'f', value: buf.readFloatBE(off) });
        off += 4;
        break;
      case 'i':
        args.push({ type: 'i', value: buf.readInt32BE(off) });
        off += 4;
        break;
      case 'h':
      case 't':
        args.push({ type: 'i', value: Number(buf.readBigInt64BE(off)) });
        off += 8;
        break;
      case 'd':
        args.push({ type: 'f', value: buf.readDoubleBE(off) });
        off += 8;
        break;
      case 's':
      case 'S': {
        const r = readString(buf, off);
        args.push({ type: 's', value: r.value });
        off = r.next;
        break;
      }
      case 'b': {
        const len = buf.readInt32BE(off);
        off += 4;
        args.push({ type: 'b', value: Buffer.from(buf.subarray(off, off + len)) });
        off += pad4(len);
        break;
      }
      case 'T':
        args.push({ type: 'T' });
        break;
      case 'F':
        args.push({ type: 'F' });
        break;
      case 'N':
        args.push({ type: 'N' });
        break;
      case 'I':
        args.push({ type: 'I' });
        break;
      default:
        throw new Error("OSC: unsupported type tag '" + t + "'");
    }
  }
  return { kind: 'message', address: addr.value, args };
}

export function decodePacket(buf: Buffer): OscPacket {
  if (buf.length >= 8 && buf.toString('ascii', 0, 7) === '#bundle' && buf[7] === 0) {
    const timetag = buf.readBigUInt64BE(8);
    const elements: OscPacket[] = [];
    let off = 16;
    while (off + 4 <= buf.length) {
      const size = buf.readInt32BE(off);
      off += 4;
      if (size < 0 || off + size > buf.length) throw new Error('OSC: bad bundle element size');
      elements.push(decodePacket(buf.subarray(off, off + size)));
      off += size;
    }
    return { kind: 'bundle', timetag, elements };
  }
  return decodeMessage(buf);
}

export function flatten(p: OscPacket): OscMessage[] {
  if (p.kind === 'message') return [p];
  return p.elements.flatMap(flatten);
}

/** Numeric value of the first argument (f, i, T/F, or numeric string), else undefined. */
export function firstNumber(m: OscMessage): number | undefined {
  const a = m.args[0];
  if (!a) return undefined;
  if (a.type === 'f' || a.type === 'i') return a.value;
  if (a.type === 'T') return 1;
  if (a.type === 'F') return 0;
  if (a.type === 's') {
    const n = Number(a.value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export function firstString(m: OscMessage): string | undefined {
  const a = m.args[0];
  return a && a.type === 's' ? a.value : undefined;
}
