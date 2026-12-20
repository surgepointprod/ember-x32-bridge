// X32 / M32 target address helpers.

export type TargetType = 'ch' | 'auxin' | 'bus' | 'mtx' | 'dca' | 'main_st' | 'main_m' | 'ch_send';

export interface Target {
  type: TargetType;
  index?: number; // channel/strip index (not used for main_st / main_m)
  send?: number; // bus index for ch_send
}

export const TARGET_RANGES: Record<TargetType, number> = {
  ch: 32,
  auxin: 8,
  bus: 16,
  mtx: 6,
  dca: 8,
  main_st: 0,
  main_m: 0,
  ch_send: 32,
};

export const TARGET_TYPES = Object.keys(TARGET_RANGES) as TargetType[];

const pad2 = (n: number) => String(n).padStart(2, '0');

export function validateTarget(t: Target): string | null {
  if (!TARGET_TYPES.includes(t.type)) return `unknown target type ${t.type}`;
  const max = TARGET_RANGES[t.type];
  if (max > 0) {
    if (!Number.isInteger(t.index) || (t.index as number) < 1 || (t.index as number) > max) {
      return `${t.type} index must be 1..${max}`;
    }
  }
  if (t.type === 'ch_send') {
    if (!Number.isInteger(t.send) || (t.send as number) < 1 || (t.send as number) > 16) {
      return 'ch_send bus must be 1..16';
    }
  }
  return null;
}

export function targetBase(t: Target): string {
  switch (t.type) {
    case 'ch':
      return `/ch/${pad2(t.index!)}`;
    case 'auxin':
      return `/auxin/${pad2(t.index!)}`;
    case 'bus':
      return `/bus/${pad2(t.index!)}`;
    case 'mtx':
      return `/mtx/${pad2(t.index!)}`;
    case 'dca':
      return `/dca/${t.index!}`;
    case 'main_st':
      return '/main/st';
    case 'main_m':
      return '/main/m';
    case 'ch_send':
      return `/ch/${pad2(t.index!)}/mix/${pad2(t.send!)}`;
  }
}

export function faderAddress(t: Target): string {
  if (t.type === 'dca') return `/dca/${t.index!}/fader`;
  if (t.type === 'ch_send') return `${targetBase(t)}/level`;
  return `${targetBase(t)}/mix/fader`;
}

export function onAddress(t: Target): string {
  if (t.type === 'dca') return `/dca/${t.index!}/on`;
  if (t.type === 'ch_send') return `${targetBase(t)}/on`;
  return `${targetBase(t)}/mix/on`;
}

export function nameAddress(t: Target): string | null {
  switch (t.type) {
    case 'dca':
      return `/dca/${t.index!}/config/name`;
    case 'main_st':
    case 'main_m':
      return `${targetBase(t)}/config/name`;
    case 'ch_send':
      return `/ch/${pad2(t.index!)}/config/name`;
    default:
      return `${targetBase(t)}/config/name`;
  }
}

export function targetKey(t: Target): string {
  return faderAddress(t);
}

export function targetLabel(t: Target): string {
  switch (t.type) {
    case 'ch':
      return `CH ${pad2(t.index!)}`;
    case 'auxin':
      return `AUX ${pad2(t.index!)}`;
    case 'bus':
      return `BUS ${pad2(t.index!)}`;
    case 'mtx':
      return `MTX ${pad2(t.index!)}`;
    case 'dca':
      return `DCA ${t.index!}`;
    case 'main_st':
      return 'MAIN ST';
    case 'main_m':
      return 'MAIN M';
    case 'ch_send':
      return `CH ${pad2(t.index!)} > BUS ${pad2(t.send!)}`;
  }
}

/** Every strip whose scribble-strip name we query on connect. */
export function allNameAddresses(): string[] {
  const out: string[] = [];
  for (let n = 1; n <= 32; n++) out.push(`/ch/${pad2(n)}/config/name`);
  for (let n = 1; n <= 8; n++) out.push(`/auxin/${pad2(n)}/config/name`);
  for (let n = 1; n <= 16; n++) out.push(`/bus/${pad2(n)}/config/name`);
  for (let n = 1; n <= 6; n++) out.push(`/mtx/${pad2(n)}/config/name`);
  for (let n = 1; n <= 8; n++) out.push(`/dca/${n}/config/name`);
  out.push('/main/st/config/name', '/main/m/config/name');
  return out;
}

/** Map a scribble-strip name address back to a strip key (fader address of the strip itself). */
export function stripKeyForNameAddress(addr: string): string | null {
  const m = addr.match(/^\/(ch|auxin|bus|mtx)\/(\d\d)\/config\/name$/);
  if (m) return `/${m[1]}/${m[2]}/mix/fader`;
  const d = addr.match(/^\/dca\/(\d)\/config\/name$/);
  if (d) return `/dca/${d[1]}/fader`;
  if (addr === '/main/st/config/name') return '/main/st/mix/fader';
  if (addr === '/main/m/config/name') return '/main/m/mix/fader';
  return null;
}

export function nameAddressForTarget(t: Target): string | null {
  return nameAddress(t);
}

/** Name key used to look up scribble names for a target (channel name for sends). */
export function nameKeyForTarget(t: Target): string {
  if (t.type === 'ch_send') return `/ch/${pad2(t.index!)}/mix/fader`;
  return faderAddress(t);
}
