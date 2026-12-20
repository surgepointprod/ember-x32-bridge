import { describe, it, expect } from 'vitest';
import { dbToFloat, floatToDb } from '../src/x32curve';

describe('X32 fader curve', () => {
  const anchors: [number, number][] = [
    [0, -90],
    [0.0625, -60],
    [0.25, -30],
    [0.5, -10],
    [0.75, 0],
    [1, 10],
  ];
  it('maps anchor floats to dB', () => {
    for (const [f, d] of anchors) expect(floatToDb(f)).toBeCloseTo(d, 6);
  });
  it('maps anchor dB to floats', () => {
    for (const [f, d] of anchors) expect(dbToFloat(d)).toBeCloseTo(f, 6);
  });
  it('is linear within each segment', () => {
    expect(floatToDb(0.03125)).toBeCloseTo(-75, 6);
    expect(floatToDb(0.15625)).toBeCloseTo(-45, 6);
    expect(floatToDb(0.375)).toBeCloseTo(-20, 6);
    expect(floatToDb(0.625)).toBeCloseTo(-5, 6);
    expect(floatToDb(0.875)).toBeCloseTo(5, 6);
  });
  it('round-trips across the range', () => {
    for (let d = -90; d <= 10; d += 0.25) expect(floatToDb(dbToFloat(d))).toBeCloseTo(d, 6);
    for (let f = 0; f <= 1; f += 1 / 1024) expect(dbToFloat(floatToDb(f))).toBeCloseTo(f, 6);
  });
  it('clamps out-of-range values', () => {
    expect(dbToFloat(-120)).toBe(0);
    expect(dbToFloat(-Infinity)).toBe(0);
    expect(dbToFloat(20)).toBe(1);
    expect(floatToDb(-1)).toBe(-90);
    expect(floatToDb(2)).toBe(10);
  });
});
