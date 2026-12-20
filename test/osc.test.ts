import { describe, it, expect } from 'vitest';
import { decodePacket, encodeMessage, f, firstNumber, firstString, flatten, i, s } from '../src/osc';
import { faderAddress, onAddress, nameAddress, allNameAddresses, validateTarget } from '../src/x32targets';

describe('OSC codec', () => {
  it('encodes an address-only query padded to 4 bytes', () => {
    const b = encodeMessage('/info');
    expect(b.length % 4).toBe(0);
    expect(b.toString('ascii', 0, 5)).toBe('/info');
    const d = decodePacket(b);
    expect(d.kind).toBe('message');
    if (d.kind === 'message') {
      expect(d.address).toBe('/info');
      expect(d.args).toEqual([]);
    }
  });
  it('round-trips float, int and string args', () => {
    const b = encodeMessage('/ch/01/mix/fader', [f(0.75)]);
    const d = decodePacket(b) as any;
    expect(d.address).toBe('/ch/01/mix/fader');
    expect(d.args[0].type).toBe('f');
    expect(d.args[0].value).toBeCloseTo(0.75, 6);

    const b2 = encodeMessage('/ch/01/mix/on', [i(1)]);
    expect(firstNumber(decodePacket(b2) as any)).toBe(1);

    const b3 = encodeMessage('/ch/01/config/name', [s('PxP')]);
    expect(firstString(decodePacket(b3) as any)).toBe('PxP');
  });
  it('decodes /info replies with four strings', () => {
    const b = encodeMessage('/info', [s('V2.07'), s('X32-01'), s('X32'), s('4.06')]);
    const d = decodePacket(b) as any;
    expect(d.args.map((a: any) => a.value)).toEqual(['V2.07', 'X32-01', 'X32', '4.06']);
  });
  it('decodes bundles', () => {
    const m1 = encodeMessage('/a', [f(0.5)]);
    const m2 = encodeMessage('/b', [i(3)]);
    const size = (m: Buffer) => { const b = Buffer.alloc(4); b.writeInt32BE(m.length); return b; };
    const bundle = Buffer.concat([Buffer.from('#bundle\0', 'ascii'), Buffer.alloc(8), size(m1), m1, size(m2), m2]);
    const msgs = flatten(decodePacket(bundle));
    expect(msgs.map((m) => m.address)).toEqual(['/a', '/b']);
  });
  it('rejects garbage', () => {
    expect(() => decodePacket(Buffer.from('nope'))).toThrow();
  });
});

describe('X32 target addresses', () => {
  it('builds the documented addresses', () => {
    expect(faderAddress({ type: 'ch', index: 1 })).toBe('/ch/01/mix/fader');
    expect(onAddress({ type: 'ch', index: 32 })).toBe('/ch/32/mix/on');
    expect(faderAddress({ type: 'auxin', index: 8 })).toBe('/auxin/08/mix/fader');
    expect(faderAddress({ type: 'bus', index: 16 })).toBe('/bus/16/mix/fader');
    expect(faderAddress({ type: 'mtx', index: 6 })).toBe('/mtx/06/mix/fader');
    expect(faderAddress({ type: 'dca', index: 3 })).toBe('/dca/3/fader');
    expect(onAddress({ type: 'dca', index: 3 })).toBe('/dca/3/on');
    expect(faderAddress({ type: 'main_st' })).toBe('/main/st/mix/fader');
    expect(onAddress({ type: 'main_m' })).toBe('/main/m/mix/on');
    expect(faderAddress({ type: 'ch_send', index: 5, send: 12 })).toBe('/ch/05/mix/12/level');
    expect(onAddress({ type: 'ch_send', index: 5, send: 12 })).toBe('/ch/05/mix/12/on');
    expect(nameAddress({ type: 'dca', index: 1 })).toBe('/dca/1/config/name');
  });
  it('queries all scribble-strip names', () => {
    const a = allNameAddresses();
    expect(a).toContain('/ch/01/config/name');
    expect(a).toContain('/auxin/01/config/name');
    expect(a).toContain('/bus/01/config/name');
    expect(a).toContain('/mtx/01/config/name');
    expect(a).toContain('/dca/1/config/name');
    expect(a.length).toBe(32 + 8 + 16 + 6 + 8 + 2);
  });
  it('validates ranges', () => {
    expect(validateTarget({ type: 'ch', index: 33 })).toBeTruthy();
    expect(validateTarget({ type: 'dca', index: 0 })).toBeTruthy();
    expect(validateTarget({ type: 'ch_send', index: 1, send: 17 })).toBeTruthy();
    expect(validateTarget({ type: 'main_st' })).toBeNull();
  });
});
