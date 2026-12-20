import { EventEmitter } from 'node:events';
import { Mapping } from './config';
import { SourceValue } from './ember';
import { dbToFloat, floatToDb, NEG_INF_DB } from './x32curve';
import { faderAddress, onAddress, targetKey, targetLabel } from './x32targets';
import { X32Client } from './x32';

export const TICK_MS = 20;
export const FOLLOW_INTERVAL_MS = 33; // ~30 Hz
const RESYNC_MS = 5000;
const EPS_FLOAT = 0.5 / 1024;

export interface Interpreted {
  kind: 'db' | 'bool' | 'none';
  db?: number;
  bool?: boolean;
  display: string;
}

/** Interpret a raw Ember+ value according to the mapping's value mode. */
export function interpret(v: SourceValue | null | undefined, mode: Mapping['source']['valueMode']): Interpreted {
  if (!v || v.raw === null || v.raw === undefined) return { kind: 'none', display: '—' };
  const raw = v.raw;
  const isBoolType = v.parameterType === 'boolean' || typeof raw === 'boolean';
  const numeric = typeof raw === 'boolean' ? (raw ? 1 : 0) : typeof raw === 'number' ? raw : Number(raw);
  const scaled = Number.isFinite(numeric) ? (v.factor && v.factor !== 0 ? numeric / v.factor : numeric) : NaN;
  const fmt = (db: number) => (db <= NEG_INF_DB ? '-∞ dB' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`);

  switch (mode) {
    case 'bool': {
      const b = typeof raw === 'boolean' ? raw : Number.isFinite(scaled) ? scaled !== 0 : String(raw).toLowerCase() === 'true' || String(raw).toLowerCase() === 'on';
      return { kind: 'bool', bool: b, display: b ? 'ON' : 'OFF' };
    }
    case 'raw':
      if (!Number.isFinite(numeric)) return { kind: 'none', display: String(raw) };
      return { kind: 'db', db: numeric, display: fmt(numeric) };
    case 'db':
    case 'float':
      if (!Number.isFinite(scaled)) return { kind: 'none', display: String(raw) };
      return { kind: 'db', db: scaled, display: fmt(scaled) };
    case 'auto':
    default:
      if (isBoolType) {
        const b = typeof raw === 'boolean' ? raw : numeric !== 0;
        return { kind: 'bool', bool: b, display: b ? 'ON' : 'OFF' };
      }
      if (!Number.isFinite(scaled)) return { kind: 'none', display: String(raw) };
      return { kind: 'db', db: scaled, display: fmt(scaled) };
  }
}

/**
 * Threshold with hysteresis. Booleans map directly (ON = open).
 * Returns null when the value is unknown (keep previous state).
 */
export function thresholdOpen(prev: boolean, iv: Interpreted, thresholdDb: number, hysteresisDb: number): boolean | null {
  if (iv.kind === 'none') return null;
  if (iv.kind === 'bool') return !!iv.bool;
  const db = iv.db!;
  if (prev) return db >= thresholdDb - hysteresisDb;
  return db >= thresholdDb;
}

interface MappingRuntime {
  open: boolean; // logical source-open state after hysteresis + invert (before hold)
  effectiveOpen: boolean; // after hold
  holdTimer: NodeJS.Timeout | null;
  initialized: boolean;
  test: 'open' | 'close' | null;
  followDb: number | null;
}

interface Ramp {
  from: number;
  to: number;
  start: number;
  dur: number;
}

interface TargetRuntime {
  key: string;
  faderAddr: string;
  onAddr: string;
  current: number | null; // float currently commanded (or read back before first command)
  ramp: Ramp | null;
  desired: number | null;
  desiredOn: boolean | null;
  lastOnSent: boolean | null;
  lastSentAt: number;
  lastFollowAt: number;
  state: 'open' | 'closed' | 'ramping' | 'hold' | 'follow' | 'idle';
  fadeInMs: number;
  fadeOutMs: number;
}

export interface SourceReader {
  getValue(path: string): SourceValue | null;
}

export class BridgeEngine extends EventEmitter {
  mappings: Mapping[] = [];
  armed = false;
  private rt = new Map<string, MappingRuntime>();
  private targets = new Map<string, TargetRuntime>();
  private timer: NodeJS.Timeout | null = null;
  private dirty = true;

  constructor(
    private x32: X32Client,
    private reader: SourceReader,
  ) {
    super();
  }

  start(): void {
    if (!this.timer) this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const r of this.rt.values()) if (r.holdTimer) clearTimeout(r.holdTimer);
  }

  setMappings(mappings: Mapping[]): void {
    this.mappings = mappings;
    const ids = new Set(mappings.map((m) => m.id));
    for (const id of [...this.rt.keys()]) {
      if (!ids.has(id)) {
        const r = this.rt.get(id)!;
        if (r.holdTimer) clearTimeout(r.holdTimer);
        this.rt.delete(id);
      }
    }
    for (const m of mappings) {
      if (!this.rt.has(m.id)) {
        this.rt.set(m.id, { open: false, effectiveOpen: false, holdTimer: null, initialized: false, test: null, followDb: null });
      }
      this.evaluate(m, true);
    }
    const keys = new Set(mappings.map((m) => targetKey(m.target)));
    for (const k of [...this.targets.keys()]) if (!keys.has(k)) this.targets.delete(k);
    this.dirty = true;
  }

  setArmed(armed: boolean): void {
    if (this.armed === armed) return;
    this.armed = armed;
    this.emit('log', armed ? 'info' : 'warn', armed ? 'Master ARMED' : 'Master BYPASS');
    if (armed) {
      // Re-sync: force outputs to be (re)sent on next tick.
      for (const t of this.targets.values()) {
        t.lastOnSent = null;
        t.current = null;
        t.ramp = null;
      }
    }
    this.dirty = true;
    this.emit('change');
  }

  /** Called whenever a source value changes. */
  onSourceChanged(path: string): void {
    for (const m of this.mappings) if (m.source.path === path) this.evaluate(m, false);
    this.dirty = true;
  }

  /** Re-evaluate everything (e.g. after reconnect / sync). */
  refreshAll(): void {
    for (const m of this.mappings) this.evaluate(m, true);
    this.dirty = true;
  }

  setTest(id: string, test: 'open' | 'close' | null): boolean {
    const m = this.mappings.find((x) => x.id === id);
    const r = this.rt.get(id);
    if (!m || !r) return false;
    r.test = r.test === test ? null : test;
    this.emit('log', 'info', `${this.label(m)}: test ${r.test ?? 'released'}`);
    this.updateEffective(m, r, false);
    this.dirty = true;
    this.emit('change');
    return true;
  }

  private label(m: Mapping): string {
    return m.name || `${m.source.label || m.source.path} -> ${targetLabel(m.target)}`;
  }

  private evaluate(m: Mapping, initial: boolean): void {
    const r = this.rt.get(m.id);
    if (!r) return;
    const iv = interpret(this.reader.getValue(m.source.path), m.source.valueMode);
    if (m.mode === 'follow') {
      if (iv.kind === 'db') {
        r.followDb = Math.min(m.follow.maxDb, Math.max(m.follow.minDb, iv.db! + m.follow.offsetDb));
      } else if (iv.kind === 'bool') {
        r.followDb = iv.bool ? m.follow.maxDb : m.follow.minDb;
      }
      return;
    }
    const p = m.mode === 'mute' ? m.mute : m.gate;
    const t = thresholdOpen(r.initialized ? r.open !== p.invert : false, iv, p.openThresholdDb, p.hysteresisDb);
    if (t === null) return;
    const next = p.invert ? !t : t;
    if (!r.initialized) {
      r.initialized = true;
      r.open = next;
      r.effectiveOpen = next;
      if (!initial) this.emit('log', 'info', `${this.label(m)}: ${next ? 'OPEN' : 'CLOSED'}`);
      return;
    }
    if (next === r.open) return;
    r.open = next;
    this.updateEffective(m, r, true);
  }

  private updateEffective(m: Mapping, r: MappingRuntime, logIt: boolean): void {
    const holdMs = m.mode === 'mute' ? m.mute.holdMs : m.gate.holdMs;
    if (r.holdTimer) {
      clearTimeout(r.holdTimer);
      r.holdTimer = null;
    }
    if (r.open) {
      if (!r.effectiveOpen) {
        r.effectiveOpen = true;
        if (logIt) this.emit('log', 'info', `${this.label(m)}: OPEN`);
      }
    } else if (r.effectiveOpen) {
      if (holdMs > 0 && m.mode !== 'follow') {
        r.holdTimer = setTimeout(() => {
          r.holdTimer = null;
          if (!r.open) {
            r.effectiveOpen = false;
            this.emit('log', 'info', `${this.label(m)}: CLOSED`);
            this.dirty = true;
            this.emit('change');
          }
        }, holdMs);
      } else {
        r.effectiveOpen = false;
        if (logIt) this.emit('log', 'info', `${this.label(m)}: CLOSED`);
      }
    }
    this.dirty = true;
    this.emit('change');
  }

  /** Effective open state of a mapping including test override. */
  mappingOpen(id: string): boolean | null {
    const r = this.rt.get(id);
    if (!r) return null;
    if (r.test) return r.test === 'open';
    return r.effectiveOpen;
  }

  private targetFor(m: Mapping): TargetRuntime {
    const key = targetKey(m.target);
    let t = this.targets.get(key);
    if (!t) {
      t = {
        key,
        faderAddr: faderAddress(m.target),
        onAddr: onAddress(m.target),
        current: null,
        ramp: null,
        desired: null,
        desiredOn: null,
        lastOnSent: null,
        lastSentAt: 0,
        lastFollowAt: 0,
        state: 'idle',
        fadeInMs: 0,
        fadeOutMs: 0,
      };
      this.targets.set(key, t);
    }
    return t;
  }

  /** Arbitrate all mappings per target and compute desired fader float / on state. */
  private arbitrate(now: number): void {
    const byTarget = new Map<string, Mapping[]>();
    for (const m of this.mappings) {
      const k = targetKey(m.target);
      if (!byTarget.has(k)) byTarget.set(k, []);
      byTarget.get(k)!.push(m);
    }
    for (const [k, ms] of byTarget) {
      const t = this.targetFor(ms[0]);
      const enabled = ms.filter((m) => m.enabled);
      let faderDb: number | null = null; // highest wins
      let onVote: boolean | null = null; // OR
      let anyHold = false;
      let fadeIn = 0;
      let fadeOut = 0;
      let hasFollow = false;
      let gateClosedDb: number | null = null;
      for (const m of enabled) {
        const r = this.rt.get(m.id)!;
        if (m.mode === 'gate') {
          const open = r.test ? r.test === 'open' : r.effectiveOpen;
          if (!r.test && !r.open && r.effectiveOpen) anyHold = true;
          const db = open ? m.gate.openLevelDb : m.gate.closedLevelDb;
          faderDb = faderDb === null ? db : Math.max(faderDb, db);
          if (!open) gateClosedDb = gateClosedDb === null ? m.gate.closedLevelDb : Math.min(gateClosedDb, m.gate.closedLevelDb);
          fadeIn = Math.max(fadeIn, m.gate.fadeInMs);
          fadeOut = Math.max(fadeOut, m.gate.fadeOutMs);
          if (m.gate.controlMute) onVote = onVote === null ? open : onVote || open;
        } else if (m.mode === 'follow') {
          hasFollow = true;
          let db = r.followDb;
          if (r.test) db = r.test === 'open' ? m.follow.maxDb : m.follow.minDb;
          if (db !== null && db !== undefined) faderDb = faderDb === null ? db : Math.max(faderDb, db);
        } else if (m.mode === 'mute') {
          const open = r.test ? r.test === 'open' : r.effectiveOpen;
          if (!r.test && !r.open && r.effectiveOpen) anyHold = true;
          onVote = onVote === null ? open : onVote || open;
        }
      }
      t.fadeInMs = fadeIn;
      t.fadeOutMs = fadeOut;
      t.desiredOn = onVote;
      if (faderDb === null) {
        t.desired = null;
      } else {
        const want = dbToFloat(faderDb);
        if (hasFollow && t.desired !== null && Math.abs(want - t.desired) > 0 && now - t.lastFollowAt < FOLLOW_INTERVAL_MS && !this.isGateTransition(t, want)) {
          // rate-limit proportional updates to ~30 Hz
        } else {
          if (hasFollow) t.lastFollowAt = now;
          t.desired = want;
        }
      }
      // state for UI
      if (enabled.length === 0) t.state = 'idle';
      else if (t.ramp) t.state = 'ramping';
      else if (anyHold) t.state = 'hold';
      else if (faderDb !== null) {
        if (hasFollow && gateClosedDb === null && enabled.every((m) => m.mode === 'follow')) t.state = 'follow';
        else t.state = t.desired !== null && t.desired > dbToFloat(gateClosedDb ?? NEG_INF_DB) + EPS_FLOAT ? 'open' : 'closed';
      } else if (onVote !== null) t.state = onVote ? 'open' : 'closed';
      void k;
    }
  }

  private isGateTransition(_t: TargetRuntime, _want: number): boolean {
    return false;
  }

  private tick(): void {
    const now = Date.now();
    this.arbitrate(now);
    for (const t of this.targets.values()) {
      if (t.desired === null && t.desiredOn === null) continue;
      if (!this.armed) continue;
      if (!this.x32.connected) continue;

      // Fader
      if (t.desired !== null) {
        if (t.current === null) {
          const readback = this.x32.faders.get(t.faderAddr);
          t.current = readback !== undefined ? readback : t.desired;
          if (readback === undefined) {
            // nothing known: jump to desired
            this.x32.setFader(t.faderAddr, t.desired);
            t.lastSentAt = now;
          }
        }
        if (t.ramp && Math.abs(t.ramp.to - t.desired) > EPS_FLOAT) t.ramp = null; // retarget
        if (!t.ramp && Math.abs(t.current - t.desired) > EPS_FLOAT) {
          const up = t.desired > t.current;
          const dur = up ? t.fadeInMs : t.fadeOutMs;
          if (dur <= TICK_MS) {
            t.current = t.desired;
            this.x32.setFader(t.faderAddr, t.current);
            t.lastSentAt = now;
          } else {
            t.ramp = { from: t.current, to: t.desired, start: now, dur };
          }
        }
        if (t.ramp) {
          const frac = Math.min(1, (now - t.ramp.start) / t.ramp.dur);
          t.current = t.ramp.from + (t.ramp.to - t.ramp.from) * frac;
          this.x32.setFader(t.faderAddr, t.current);
          t.lastSentAt = now;
          if (frac >= 1) {
            t.current = t.ramp.to;
            t.ramp = null;
          }
        } else if (now - t.lastSentAt > RESYNC_MS && this.x32.faders.get(t.faderAddr) !== undefined && Math.abs((this.x32.faders.get(t.faderAddr) as number) - t.current) > 2 / 1024) {
          // someone moved the fader on the desk: re-assert
          this.x32.setFader(t.faderAddr, t.current);
          t.lastSentAt = now;
        }
      }

      // On/mute
      if (t.desiredOn !== null && t.lastOnSent !== t.desiredOn) {
        this.x32.setOn(t.onAddr, t.desiredOn);
        t.lastOnSent = t.desiredOn;
      }
    }
    if (this.dirty) {
      this.dirty = false;
      this.emit('change');
    }
  }

  /** Addresses the X32 client should track for live readback. */
  watchedAddresses(): string[] {
    const out = new Set<string>();
    for (const m of this.mappings) {
      out.add(faderAddress(m.target));
      out.add(onAddress(m.target));
    }
    return [...out];
  }

  mappingStatus(m: Mapping) {
    const r = this.rt.get(m.id);
    const iv = interpret(this.reader.getValue(m.source.path), m.source.valueMode);
    let state: string = 'unknown';
    if (r) {
      if (r.test) state = r.test === 'open' ? 'test-open' : 'test-close';
      else if (m.mode === 'follow') state = r.followDb === null ? 'unknown' : 'follow';
      else if (!r.initialized) state = 'unknown';
      else if (!r.open && r.effectiveOpen) state = 'hold';
      else state = r.effectiveOpen ? 'open' : 'closed';
    }
    return {
      id: m.id,
      source: { raw: this.reader.getValue(m.source.path)?.raw ?? null, kind: iv.kind, db: iv.db ?? null, bool: iv.bool ?? null, display: iv.display },
      state,
      open: r ? (r.test ? r.test === 'open' : r.effectiveOpen) : null,
      test: r?.test ?? null,
      followDb: r?.followDb ?? null,
    };
  }

  targetStatus() {
    const out: Record<string, any> = {};
    for (const t of this.targets.values()) {
      const readback = this.x32.faders.get(t.faderAddr);
      const fl = readback !== undefined ? readback : t.current;
      const on = this.x32.ons.get(t.onAddr);
      out[t.key] = {
        key: t.key,
        fader: fl ?? null,
        db: fl === undefined || fl === null ? null : floatToDb(fl),
        on: on === undefined ? null : on === 1,
        state: t.state,
        commanded: t.current,
        desired: t.desired,
        desiredOn: t.desiredOn,
      };
    }
    return out;
  }
}
