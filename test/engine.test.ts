import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BridgeEngine, interpret, thresholdOpen } from '../src/engine';
import { normalizeMapping, Mapping } from '../src/config';
import { SourceValue } from '../src/ember';
import { dbToFloat } from '../src/x32curve';

class FakeX32 {
  connected = true;
  faders = new Map<string, number>();
  ons = new Map<string, number>();
  faderLog: { t: number; addr: string; v: number }[] = [];
  onLog: { t: number; addr: string; v: boolean }[] = [];
  setFader(a: string, v: number) { this.faders.set(a, v); this.faderLog.push({ t: Date.now(), addr: a, v }); return true; }
  setOn(a: string, v: boolean) { this.ons.set(a, v ? 1 : 0); this.onLog.push({ t: Date.now(), addr: a, v }); return true; }
}

const values = new Map<string, SourceValue>();
const reader = { getValue: (p: string) => values.get(p) ?? null };
function setDb(path: string, db: number, factor = 10) {
  values.set(path, { raw: Math.round(db * factor), parameterType: 'integer', factor, numberPath: '', updatedAt: Date.now() });
}
function setBool(path: string, b: boolean) {
  values.set(path, { raw: b, parameterType: 'boolean', numberPath: '', updatedAt: Date.now() });
}

function mk(partial: any): Mapping {
  return normalizeMapping(partial);
}

let x32: FakeX32;
let engine: BridgeEngine;

beforeEach(() => {
  vi.useFakeTimers();
  values.clear();
  x32 = new FakeX32();
  engine = new BridgeEngine(x32 as any, reader);
  engine.start();
});
afterEach(() => {
  engine.stop();
  vi.useRealTimers();
});

const last = (addr: string) => {
  const l = x32.faderLog.filter((e) => e.addr === addr);
  return l.length ? l[l.length - 1].v : undefined;
};

describe('interpretation', () => {
  it('normalizes scaled integers by factor', () => {
    const v: SourceValue = { raw: -255, parameterType: 'integer', factor: 10, numberPath: '', updatedAt: 0 };
    expect(interpret(v, 'auto').db).toBeCloseTo(-25.5);
    expect(interpret(v, 'db').db).toBeCloseTo(-25.5);
    expect(interpret(v, 'raw').db).toBe(-255);
  });
  it('auto detects booleans', () => {
    const v: SourceValue = { raw: true, parameterType: 'boolean', numberPath: '', updatedAt: 0 };
    expect(interpret(v, 'auto')).toMatchObject({ kind: 'bool', bool: true });
    expect(interpret(v, 'bool').bool).toBe(true);
  });
  it('applies hysteresis', () => {
    expect(thresholdOpen(false, { kind: 'db', db: -61, display: '' }, -60, 3)).toBe(false);
    expect(thresholdOpen(false, { kind: 'db', db: -60, display: '' }, -60, 3)).toBe(true);
    expect(thresholdOpen(true, { kind: 'db', db: -62, display: '' }, -60, 3)).toBe(true);
    expect(thresholdOpen(true, { kind: 'db', db: -63.5, display: '' }, -60, 3)).toBe(false);
  });
});

describe('gate mode', () => {
  it('opens and closes the X32 fader following the source threshold', () => {
    const m = mk({ source: { path: 'a' }, target: { type: 'ch', index: 1 }, gate: { holdMs: 0, fadeInMs: 0, fadeOutMs: 0 } });
    setDb('a', -100);
    engine.setMappings([m]);
    engine.setArmed(true);
    vi.advanceTimersByTime(100);
    expect(last('/ch/01/mix/fader')).toBe(0);
    setDb('a', 0);
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(100);
    expect(last('/ch/01/mix/fader')).toBeCloseTo(0.75, 3);
    setDb('a', -100);
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(100);
    expect(last('/ch/01/mix/fader')).toBe(0);
  });

  it('does not chatter inside the hysteresis band', () => {
    const m = mk({ source: { path: 'a' }, target: { type: 'ch', index: 1 }, gate: { holdMs: 0, openThresholdDb: -60, hysteresisDb: 3 } });
    setDb('a', -50);
    engine.setMappings([m]);
    expect(engine.mappingOpen(m.id)).toBe(true);
    setDb('a', -62);
    engine.onSourceChanged('a');
    expect(engine.mappingOpen(m.id)).toBe(true);
    setDb('a', -63.1);
    engine.onSourceChanged('a');
    expect(engine.mappingOpen(m.id)).toBe(false);
    setDb('a', -61);
    engine.onSourceChanged('a');
    expect(engine.mappingOpen(m.id)).toBe(false);
  });

  it('holds the open state for holdMs before closing, cancelling if the source reopens', () => {
    const m = mk({ source: { path: 'a' }, target: { type: 'ch', index: 1 }, gate: { holdMs: 150 } });
    setDb('a', 0);
    engine.setMappings([m]);
    setDb('a', -100);
    engine.onSourceChanged('a');
    expect(engine.mappingStatus(m).state).toBe('hold');
    vi.advanceTimersByTime(100);
    expect(engine.mappingOpen(m.id)).toBe(true);
    setDb('a', 0); // reopen during hold
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(300);
    expect(engine.mappingOpen(m.id)).toBe(true);
    setDb('a', -100);
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(100);
    expect(engine.mappingOpen(m.id)).toBe(true);
    vi.advanceTimersByTime(100);
    expect(engine.mappingOpen(m.id)).toBe(false);
  });

  it('ramps smoothly over fadeInMs / fadeOutMs in 20 ms ticks', () => {
    const m = mk({ source: { path: 'a' }, target: { type: 'ch', index: 1 }, gate: { holdMs: 0, fadeInMs: 200, fadeOutMs: 400 } });
    setDb('a', -100);
    engine.setMappings([m]);
    engine.setArmed(true);
    vi.advanceTimersByTime(60);
    x32.faderLog.length = 0;
    setDb('a', 0);
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(100);
    const mid = last('/ch/01/mix/fader')!;
    expect(mid).toBeGreaterThan(0.05);
    expect(mid).toBeLessThan(0.7);
    vi.advanceTimersByTime(200);
    expect(last('/ch/01/mix/fader')).toBeCloseTo(0.75, 3);
    const up = x32.faderLog.filter((e) => e.addr === '/ch/01/mix/fader');
    expect(up.length).toBeGreaterThanOrEqual(8); // ~200ms / 20ms
    for (let k = 1; k < up.length; k++) expect(up[k].v).toBeGreaterThanOrEqual(up[k - 1].v);

    x32.faderLog.length = 0;
    setDb('a', -100);
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(200);
    const midDown = last('/ch/01/mix/fader')!;
    expect(midDown).toBeLessThan(0.7);
    expect(midDown).toBeGreaterThan(0.05);
    vi.advanceTimersByTime(300);
    expect(last('/ch/01/mix/fader')).toBe(0);
    const down = x32.faderLog;
    for (let k = 1; k < down.length; k++) expect(down[k].v).toBeLessThanOrEqual(down[k - 1].v);
  });

  it('controlMute drives /mix/on', () => {
    const m = mk({ source: { path: 'a' }, target: { type: 'bus', index: 2 }, gate: { holdMs: 0, controlMute: true } });
    setDb('a', -100);
    engine.setMappings([m]);
    engine.setArmed(true);
    vi.advanceTimersByTime(50);
    expect(x32.ons.get('/bus/02/mix/on')).toBe(0);
    setDb('a', 0);
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(50);
    expect(x32.ons.get('/bus/02/mix/on')).toBe(1);
  });

  it('invert flips the gate', () => {
    const m = mk({ source: { path: 'a' }, target: { type: 'ch', index: 1 }, gate: { invert: true } });
    setDb('a', 0);
    engine.setMappings([m]);
    expect(engine.mappingOpen(m.id)).toBe(false);
    setDb('a', -100);
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(200);
    expect(engine.mappingOpen(m.id)).toBe(true);
  });

  it('gates on boolean sources (Fader On)', () => {
    const m = mk({ source: { path: 'on' }, target: { type: 'ch', index: 1 }, gate: { holdMs: 0 } });
    setBool('on', false);
    engine.setMappings([m]);
    expect(engine.mappingOpen(m.id)).toBe(false);
    setBool('on', true);
    engine.onSourceChanged('on');
    expect(engine.mappingOpen(m.id)).toBe(true);
  });
});

describe('arbitration, bypass and test', () => {
  it('many-to-1 uses OR: stays open while any source is open', () => {
    const a = mk({ source: { path: 'a' }, target: { type: 'dca', index: 1 }, gate: { holdMs: 0, fadeInMs: 0, fadeOutMs: 0 } });
    const b = mk({ source: { path: 'b' }, target: { type: 'dca', index: 1 }, gate: { holdMs: 0, fadeInMs: 0, fadeOutMs: 0 } });
    setDb('a', -100);
    setDb('b', -100);
    engine.setMappings([a, b]);
    engine.setArmed(true);
    vi.advanceTimersByTime(50);
    expect(last('/dca/1/fader')).toBe(0);
    setDb('a', 0);
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(50);
    expect(last('/dca/1/fader')).toBeCloseTo(0.75, 3);
    setDb('b', 0);
    engine.onSourceChanged('b');
    setDb('a', -100);
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(50);
    expect(last('/dca/1/fader')).toBeCloseTo(0.75, 3); // b still open
    setDb('b', -100);
    engine.onSourceChanged('b');
    vi.advanceTimersByTime(50);
    expect(last('/dca/1/fader')).toBe(0);
  });

  it('highest-wins between gate and follow on the same target', () => {
    const g = mk({ source: { path: 'a' }, target: { type: 'ch', index: 3 }, gate: { holdMs: 0, fadeInMs: 0, fadeOutMs: 0, openLevelDb: -10 } });
    const f = mk({ source: { path: 'b' }, target: { type: 'ch', index: 3 }, mode: 'follow', follow: { offsetDb: 0 } });
    setDb('a', 0);
    setDb('b', -20);
    engine.setMappings([g, f]);
    engine.setArmed(true);
    vi.advanceTimersByTime(100);
    expect(last('/ch/03/mix/fader')).toBeCloseTo(dbToFloat(-10), 3);
    setDb('b', -5);
    engine.onSourceChanged('b');
    vi.advanceTimersByTime(100);
    expect(last('/ch/03/mix/fader')).toBeCloseTo(dbToFloat(-5), 3);
  });

  it('follow maps source dB with offset and clamps', () => {
    const f = mk({ source: { path: 'b' }, target: { type: 'auxin', index: 2 }, mode: 'follow', follow: { offsetDb: -6, minDb: -40, maxDb: 0 } });
    setDb('b', -10);
    engine.setMappings([f]);
    engine.setArmed(true);
    vi.advanceTimersByTime(100);
    expect(last('/auxin/02/mix/fader')).toBeCloseTo(dbToFloat(-16), 3);
    setDb('b', -60);
    engine.onSourceChanged('b');
    vi.advanceTimersByTime(100);
    expect(last('/auxin/02/mix/fader')).toBeCloseTo(dbToFloat(-40), 3);
  });

  it('mute mode drives /mix/on only', () => {
    const m = mk({ source: { path: 'a' }, target: { type: 'ch', index: 4 }, mode: 'mute', mute: { holdMs: 0 } });
    setDb('a', -100);
    engine.setMappings([m]);
    engine.setArmed(true);
    vi.advanceTimersByTime(50);
    expect(x32.ons.get('/ch/04/mix/on')).toBe(0);
    expect(x32.faderLog.length).toBe(0);
    setDb('a', 0);
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(50);
    expect(x32.ons.get('/ch/04/mix/on')).toBe(1);
  });

  it('BYPASS stops all writes but keeps monitoring; ARMED re-syncs', () => {
    const m = mk({ source: { path: 'a' }, target: { type: 'ch', index: 1 }, gate: { holdMs: 0, fadeInMs: 0, fadeOutMs: 0, controlMute: true } });
    setDb('a', -100);
    engine.setMappings([m]);
    engine.setArmed(false);
    setDb('a', 0);
    engine.onSourceChanged('a');
    vi.advanceTimersByTime(200);
    expect(x32.faderLog.length).toBe(0);
    expect(x32.onLog.length).toBe(0);
    expect(engine.mappingOpen(m.id)).toBe(true);
    engine.setArmed(true);
    vi.advanceTimersByTime(100);
    expect(last('/ch/01/mix/fader')).toBeCloseTo(0.75, 3);
    expect(x32.ons.get('/ch/01/mix/on')).toBe(1);
  });

  it('disabled mappings do not drive the target', () => {
    const m = mk({ source: { path: 'a' }, target: { type: 'ch', index: 1 }, enabled: false, gate: { holdMs: 0 } });
    setDb('a', 0);
    engine.setMappings([m]);
    engine.setArmed(true);
    vi.advanceTimersByTime(100);
    expect(x32.faderLog.length).toBe(0);
  });

  it('test open / close override the source', () => {
    const m = mk({ source: { path: 'a' }, target: { type: 'ch', index: 1 }, gate: { holdMs: 0, fadeInMs: 0, fadeOutMs: 0 } });
    setDb('a', -100);
    engine.setMappings([m]);
    engine.setArmed(true);
    engine.setTest(m.id, 'open');
    vi.advanceTimersByTime(50);
    expect(last('/ch/01/mix/fader')).toBeCloseTo(0.75, 3);
    engine.setTest(m.id, 'close');
    vi.advanceTimersByTime(50);
    expect(last('/ch/01/mix/fader')).toBe(0);
    engine.setTest(m.id, 'close'); // toggle off -> release
    expect(engine.mappingStatus(m).test).toBeNull();
  });
});
