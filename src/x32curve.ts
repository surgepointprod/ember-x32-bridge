/**
 * Behringer X32 / M32 fader taper: 4-segment piecewise-linear mapping between
 * the OSC float (0.0 .. 1.0) and dB.
 *
 *   0.0    = -oo   (treated as -90 dB for arithmetic)
 *   0.0625 = -60 dB
 *   0.25   = -30 dB
 *   0.5    = -10 dB
 *   0.75   =   0 dB
 *   1.0    = +10 dB
 *
 * Segments: [-90,-60] over [0,1/16]; [-60,-30] over [1/16,1/4];
 *           [-30,-10] over [1/4,1/2]; [-10,+10] over [1/2,1].
 */

export const NEG_INF_DB = -90;
export const MAX_DB = 10;

export function floatToDb(f: number): number {
  if (!Number.isFinite(f) || f <= 0) return NEG_INF_DB;
  if (f >= 1) return MAX_DB;
  if (f >= 0.5) return f * 40 - 30;
  if (f >= 0.25) return f * 80 - 50;
  if (f >= 0.0625) return f * 160 - 70;
  return f * 480 - 90;
}

export function dbToFloat(db: number): number {
  if (!Number.isFinite(db) || db <= NEG_INF_DB) return 0;
  if (db >= MAX_DB) return 1;
  if (db >= -10) return (db + 30) / 40;
  if (db >= -30) return (db + 50) / 80;
  if (db >= -60) return (db + 70) / 160;
  return (db + 90) / 480;
}

/** Round to the console's 1/1024 fader resolution. */
export function quantizeFloat(f: number): number {
  return Math.round(Math.min(1, Math.max(0, f)) * 1024) / 1024;
}

export function formatDb(db: number | null | undefined, digits = 1): string {
  if (db === null || db === undefined || !Number.isFinite(db)) return '—';
  if (db <= NEG_INF_DB) return '-∞';
  return (db > 0 ? '+' : '') + db.toFixed(digits);
}
