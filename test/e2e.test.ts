// Real end-to-end: Ember+ S101/Glow provider -> Ember+ client -> bridge engine -> UDP OSC -> mock X32.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeApp } from '../src/server';
import { defaultConfig } from '../src/config';
import { SimEmberProvider } from '../src/sim/emberProvider';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean | Promise<boolean>, ms = 5000, what = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await sleep(25);
  }
  throw new Error(`timeout waiting for ${what}`);
}

let app: BridgeApp;
let base: string;
let provider: SimEmberProvider;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'exb-e2e-'));

async function api(method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}
const x32 = () => app.sim!.x32;

async function startApp(simPorts: { ember: number; x32: number }) {
  const cfg = defaultConfig();
  cfg.ember = { host: '127.0.0.1', port: simPorts.ember };
  cfg.x32 = { host: '127.0.0.1', port: simPorts.x32 };
  const a = new BridgeApp({ configFile: path.join(tmp, `config-${simPorts.ember}.json`), publicDir: path.resolve(__dirname, '../public'), sim: true }, cfg);
  await a.start(simPorts);
  const port = await a.listen(0, '127.0.0.1');
  return { a, url: `http://127.0.0.1:${port}` };
}

beforeAll(async () => {
  const r = await startApp({ ember: 19100, x32: 19123 });
  app = r.a;
  base = r.url;
  provider = app.sim!.ember;
  await waitFor(() => app.ember.connected && app.x32.connected, 8000, 'connections');
});

afterAll(async () => {
  await app.stop();
});

describe('Ember+ tree browser', () => {
  it('discovers the live tree with Glow metadata', async () => {
    const root = await api('GET', '/api/ember/tree');
    expect(root.status).toBe(200);
    expect(root.body.children[0].identifier).toBe('SimBrio');
    const pxp = await api('GET', '/api/ember/tree?path=' + encodeURIComponent('SimBrio/Faders/PxP'));
    const fader = pxp.body.children.find((c: any) => c.identifier === 'Fader');
    expect(fader).toMatchObject({ type: 'parameter', parameterType: 'integer', factor: 10, minimum: -1440, maximum: 100, value: -1440, scaledValue: -144 });
    expect(fader.idPath).toBe('SimBrio/Faders/PxP/Fader');
    const on = pxp.body.children.find((c: any) => c.identifier === 'On');
    expect(on.parameterType).toBe('boolean');
    // numbered paths resolve too
    const num = await api('GET', '/api/ember/tree?path=' + encodeURIComponent('1/1'));
    expect(num.body.children.length).toBe(8);
    const missing = await api('GET', '/api/ember/tree?path=Nope');
    expect(missing.status).toBe(404);
  });
  it('reads X32 scribble-strip names', async () => {
    await waitFor(async () => (await api('GET', '/api/state')).body.names['/ch/01/mix/fader'] === 'PxP', 3000, 'names');
  });
});

describe('gate follow over real protocols', () => {
  let id = '';
  it('creates a mapping and arms', async () => {
    const r = await api('POST', '/api/mappings', {
      name: 'PxP',
      source: { path: 'SimBrio/Faders/PxP/Fader', label: 'Fader' },
      target: { type: 'ch', index: 1 },
      mode: 'gate',
      gate: { controlMute: true, fadeInMs: 200, fadeOutMs: 300, holdMs: 150 },
    });
    expect(r.status).toBe(201);
    id = r.body.id;
    await api('POST', '/api/armed', { armed: true });
    await waitFor(() => x32().get('/ch/01/mix/on') === 0, 3000, 'initial closed mute');
    await waitFor(async () => (await api('GET', '/api/state')).body.mappings[0].status.source.raw === -1440, 3000, 'initial source read');
  });

  it('opens X32 CH 01 with a smooth ramp when the Brio fader opens', async () => {
    x32().received.length = 0;
    provider.setFaderDb(1, 0);
    await waitFor(() => x32().get('/ch/01/mix/fader') === 0.75, 3000, 'fader open');
    expect(x32().get('/ch/01/mix/on')).toBe(1);
    const steps = x32().received.filter((r) => r.address === '/ch/01/mix/fader').map((r) => r.value as number);
    expect(steps.length).toBeGreaterThanOrEqual(5);
    for (let k = 1; k < steps.length; k++) expect(steps[k]).toBeGreaterThanOrEqual(steps[k - 1]);
    const st = (await api('GET', '/api/state')).body;
    expect(st.mappings[0].status.source.display).toBe('0.0 dB');
    expect(st.mappings[0].status.state).toBe('open');
  });

  it('respects hysteresis: -62 dB stays open, -64 dB closes after hold with fade out', async () => {
    provider.setFaderDb(1, -62);
    await sleep(500);
    expect(x32().get('/ch/01/mix/fader')).toBe(0.75);
    x32().received.length = 0;
    provider.setFaderDb(1, -64);
    await sleep(80);
    expect(x32().get('/ch/01/mix/fader')).toBe(0.75); // hold
    await waitFor(() => x32().get('/ch/01/mix/fader') === 0, 3000, 'fader closed');
    const steps = x32().received.filter((r) => r.address === '/ch/01/mix/fader').map((r) => r.value as number);
    expect(steps.length).toBeGreaterThanOrEqual(6);
    for (let k = 1; k < steps.length; k++) expect(steps[k]).toBeLessThanOrEqual(steps[k - 1]);
    expect(x32().get('/ch/01/mix/on')).toBe(0);
  });

  it('many-to-1 OR: second source on the same channel keeps it open', async () => {
    const r = await api('POST', '/api/mappings', {
      source: { path: 'SimBrio/Faders/Color/Fader' },
      target: { type: 'ch', index: 1 },
      mode: 'gate',
      gate: { holdMs: 0, fadeInMs: 0, fadeOutMs: 0 },
    });
    expect(r.status).toBe(201);
    provider.setFaderDb(1, 0);
    provider.setFaderDb(2, 0);
    await waitFor(() => x32().get('/ch/01/mix/fader') === 0.75, 3000, 'open');
    provider.setFaderDb(1, -100);
    await sleep(600);
    expect(x32().get('/ch/01/mix/fader')).toBe(0.75);
    provider.setFaderDb(2, -100);
    await waitFor(() => x32().get('/ch/01/mix/fader') === 0, 3000, 'closed');
    await api('DELETE', `/api/mappings/${r.body.id}`);
  });

  it('BYPASS blocks writes; test buttons work when armed', async () => {
    await api('POST', '/api/armed', { armed: false });
    await sleep(100);
    provider.setFaderDb(1, 0);
    await sleep(500);
    expect(x32().get('/ch/01/mix/fader')).toBe(0);
    await api('POST', '/api/armed', { armed: true });
    await waitFor(() => x32().get('/ch/01/mix/fader') === 0.75, 3000, 're-sync open');
    provider.setFaderDb(1, -100);
    await waitFor(() => x32().get('/ch/01/mix/fader') === 0, 3000, 'closed');
    await api('POST', `/api/mappings/${id}/test`, { action: 'open' });
    await waitFor(() => x32().get('/ch/01/mix/fader') === 0.75, 3000, 'test open');
    await api('POST', `/api/mappings/${id}/test`, { action: 'close' });
    await waitFor(() => x32().get('/ch/01/mix/fader') === 0, 3000, 'test close');
    await api('POST', `/api/mappings/${id}/test`, { action: 'release' });
  });

  it('persists config atomically and exports/imports showfiles', async () => {
    await sleep(400);
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'config-19100.json'), 'utf8'));
    expect(saved.mappings.length).toBe(1);
    const exp = await api('GET', '/api/showfile/export');
    expect(exp.body.mappings[0].source.path).toBe('SimBrio/Faders/PxP/Fader');
    const imp = await api('POST', '/api/showfile/import', exp.body);
    expect(imp.body.mappings).toBe(1);
    const st = (await api('GET', '/api/state')).body;
    expect(st.armed).toBe(false); // imports land in BYPASS
    expect(st.mappings.length).toBe(1);
  });
});

describe('mute follow, follow mode and other targets', () => {
  it('mute mode follows a boolean Fader On to /dca/N/on', async () => {
    const r = await api('POST', '/api/mappings', {
      source: { path: '1/1/3/2' },
      target: { type: 'dca', index: 2 },
      mode: 'mute',
      mute: { holdMs: 0 },
    });
    expect(r.status).toBe(201);
    await api('POST', '/api/armed', { armed: true });
    await waitFor(() => x32().get('/dca/2/on') === 0, 3000, 'dca muted');
    provider.setOn(3, true);
    await waitFor(() => x32().get('/dca/2/on') === 1, 3000, 'dca unmuted');
  });

  it('follow mode tracks proportionally on a channel send', async () => {
    await api('POST', '/api/mappings', {
      source: { path: 'SimBrio/Faders/Sideline1/Fader' },
      target: { type: 'ch_send', index: 4, send: 3 },
      mode: 'follow',
      follow: { offsetDb: 0, minDb: -90, maxDb: 10 },
    });
    provider.setFaderDb(4, -20);
    await waitFor(() => Math.abs((x32().get('/ch/04/mix/03/level') as number) - 0.375) < 0.002, 3000, 'send at -20 dB');
    provider.setFaderDb(4, -45);
    await waitFor(() => Math.abs((x32().get('/ch/04/mix/03/level') as number) - 0.15625) < 0.002, 3000, 'send at -45 dB');
  });
});

describe('reconnect', () => {
  it('re-subscribes mapped paths after the Ember+ provider drops and returns', async () => {
    await api('POST', '/api/armed', { armed: true });
    provider.setFaderDb(1, -100);
    await waitFor(() => x32().get('/ch/01/mix/fader') === 0, 3000, 'closed');
    provider.stop();
    await waitFor(() => !app.ember.connected, 5000, 'ember disconnect detected');
    const p2 = new SimEmberProvider(19100, '127.0.0.1');
    await p2.start();
    provider = p2;
    app.sim!.ember = p2;
    await waitFor(() => app.ember.connected, 15000, 'ember reconnect');
    await sleep(500);
    p2.setFaderDb(1, 0);
    await waitFor(() => x32().get('/ch/01/mix/fader') === 0.75, 5000, 'open after reconnect');
    p2.setFaderDb(1, -100);
    await waitFor(() => x32().get('/ch/01/mix/fader') === 0, 5000, 'close after reconnect');
  });
});
