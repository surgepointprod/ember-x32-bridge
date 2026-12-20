import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Target, TargetType, validateTarget } from './x32targets';

export type ValueMode = 'auto' | 'db' | 'float' | 'bool' | 'raw';
export type MappingMode = 'gate' | 'follow' | 'mute';

export interface Source {
  path: string; // Ember+ path: numbered (1.2.3) or identifier path
  label?: string; // identifier/description captured when picked in the tree browser
  valueMode: ValueMode;
}

export interface GateParams {
  openThresholdDb: number;
  hysteresisDb: number;
  holdMs: number;
  openLevelDb: number;
  closedLevelDb: number;
  fadeInMs: number;
  fadeOutMs: number;
  controlMute: boolean;
  invert: boolean;
}

export interface FollowParams {
  offsetDb: number;
  minDb: number;
  maxDb: number;
}

export interface MuteParams {
  openThresholdDb: number;
  hysteresisDb: number;
  holdMs: number;
  invert: boolean;
}

export interface Mapping {
  id: string;
  enabled: boolean;
  name?: string;
  source: Source;
  target: Target;
  mode: MappingMode;
  gate: GateParams;
  follow: FollowParams;
  mute: MuteParams;
}

export interface Config {
  version: 1;
  ember: { host: string; port: number };
  x32: { host: string; port: number };
  armed: boolean;
  mappings: Mapping[];
}

export const DEFAULT_GATE: GateParams = {
  openThresholdDb: -60,
  hysteresisDb: 3,
  holdMs: 150,
  openLevelDb: 0,
  closedLevelDb: -90,
  fadeInMs: 40,
  fadeOutMs: 80,
  controlMute: false,
  invert: false,
};
export const DEFAULT_FOLLOW: FollowParams = { offsetDb: 0, minDb: -90, maxDb: 10 };
export const DEFAULT_MUTE: MuteParams = { openThresholdDb: -60, hysteresisDb: 3, holdMs: 150, invert: false };

export function defaultConfig(): Config {
  return {
    version: 1,
    ember: { host: '127.0.0.1', port: 9000 },
    x32: { host: '127.0.0.1', port: 10023 },
    armed: false,
    mappings: [],
  };
}

const num = (v: unknown, d: number, lo = -200, hi = 1e7): number => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) return d;
  return Math.min(hi, Math.max(lo, n));
};
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d);

export class ValidationError extends Error {}

export function normalizeMapping(raw: any, existingId?: string): Mapping {
  if (!raw || typeof raw !== 'object') throw new ValidationError('mapping must be an object');
  const src = raw.source ?? {};
  const p = typeof src.path === 'string' ? src.path.trim() : '';
  if (!p) throw new ValidationError('source.path is required');
  const valueMode: ValueMode = ['auto', 'db', 'float', 'bool', 'raw'].includes(src.valueMode) ? src.valueMode : 'auto';
  const tgt = raw.target ?? {};
  const target: Target = { type: tgt.type as TargetType };
  if (tgt.index !== undefined && tgt.index !== null && tgt.index !== '') target.index = Number(tgt.index);
  if (tgt.send !== undefined && tgt.send !== null && tgt.send !== '') target.send = Number(tgt.send);
  const terr = validateTarget(target);
  if (terr) throw new ValidationError(terr);
  const mode: MappingMode = ['gate', 'follow', 'mute'].includes(raw.mode) ? raw.mode : 'gate';
  const g = raw.gate ?? {};
  const fo = raw.follow ?? {};
  const mu = raw.mute ?? {};
  const gate: GateParams = {
    openThresholdDb: num(g.openThresholdDb, DEFAULT_GATE.openThresholdDb, -90, 10),
    hysteresisDb: num(g.hysteresisDb, DEFAULT_GATE.hysteresisDb, 0, 100),
    holdMs: num(g.holdMs, DEFAULT_GATE.holdMs, 0, 60000),
    openLevelDb: num(g.openLevelDb, DEFAULT_GATE.openLevelDb, -90, 10),
    closedLevelDb: num(g.closedLevelDb, DEFAULT_GATE.closedLevelDb, -90, 10),
    fadeInMs: num(g.fadeInMs, DEFAULT_GATE.fadeInMs, 0, 60000),
    fadeOutMs: num(g.fadeOutMs, DEFAULT_GATE.fadeOutMs, 0, 60000),
    controlMute: bool(g.controlMute, DEFAULT_GATE.controlMute),
    invert: bool(g.invert, DEFAULT_GATE.invert),
  };
  const follow: FollowParams = {
    offsetDb: num(fo.offsetDb, 0, -100, 100),
    minDb: num(fo.minDb, -90, -90, 10),
    maxDb: num(fo.maxDb, 10, -90, 10),
  };
  if (follow.minDb > follow.maxDb) [follow.minDb, follow.maxDb] = [follow.maxDb, follow.minDb];
  const mute: MuteParams = {
    openThresholdDb: num(mu.openThresholdDb, -60, -90, 10),
    hysteresisDb: num(mu.hysteresisDb, 3, 0, 100),
    holdMs: num(mu.holdMs, 150, 0, 60000),
    invert: bool(mu.invert, false),
  };
  const m: Mapping = {
    id: existingId ?? (typeof raw.id === 'string' && /^[\w-]{1,64}$/.test(raw.id) ? raw.id : crypto.randomUUID()),
    enabled: bool(raw.enabled, true),
    source: { path: p, valueMode },
    target,
    mode,
    gate,
    follow,
    mute,
  };
  if (typeof src.label === 'string' && src.label) m.source.label = src.label.slice(0, 200);
  if (typeof raw.name === 'string' && raw.name.trim()) m.name = raw.name.trim().slice(0, 100);
  return m;
}

export function normalizeConfig(raw: any): Config {
  const d = defaultConfig();
  if (!raw || typeof raw !== 'object') return d;
  const c: Config = {
    version: 1,
    ember: {
      host: typeof raw.ember?.host === 'string' && raw.ember.host.trim() ? raw.ember.host.trim() : d.ember.host,
      port: Math.round(num(raw.ember?.port, 9000, 1, 65535)),
    },
    x32: {
      host: typeof raw.x32?.host === 'string' && raw.x32.host.trim() ? raw.x32.host.trim() : d.x32.host,
      port: Math.round(num(raw.x32?.port, 10023, 1, 65535)),
    },
    armed: bool(raw.armed, false),
    mappings: [],
  };
  const ids = new Set<string>();
  if (Array.isArray(raw.mappings)) {
    for (const rm of raw.mappings) {
      const m = normalizeMapping(rm);
      if (ids.has(m.id)) m.id = crypto.randomUUID();
      ids.add(m.id);
      c.mappings.push(m);
    }
  }
  return c;
}

export function loadConfig(file: string): Config {
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (e: any) {
    if (e?.code !== 'ENOENT') console.error(`config: failed to load ${file}: ${e?.message ?? e}`);
    return defaultConfig();
  }
}

/** Atomic write: temp file in the same directory, fsync, rename. */
export function saveConfigAtomic(file: string, cfg: Config): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(cfg, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}
