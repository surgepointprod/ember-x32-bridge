import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { Config, Mapping, normalizeConfig, normalizeMapping, saveConfigAtomic, ValidationError } from './config';
import { EmberSource } from './ember';
import { BridgeEngine } from './engine';
import { X32Client } from './x32';
import { nameKeyForTarget, targetKey, targetLabel, TARGET_RANGES } from './x32targets';
import { SimEmberProvider } from './sim/emberProvider';
import { X32Mock } from './sim/x32Mock';

export const VERSION = '1.0.0';

export interface LogEntry {
  t: number;
  level: string;
  msg: string;
}

export interface AppOptions {
  configFile: string;
  publicDir: string;
  sim?: boolean;
}

export class BridgeApp {
  config: Config;
  ember: EmberSource;
  x32: X32Client;
  engine: BridgeEngine;
  sim: { ember: SimEmberProvider; x32: X32Mock } | null = null;
  logs: LogEntry[] = [];
  server: http.Server;
  wss: WebSocketServer;
  private broadcastTimer: NodeJS.Timeout | null = null;
  private pendingBroadcast = false;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(public opts: AppOptions, config: Config) {
    this.config = config;
    this.ember = new EmberSource(config.ember.host, config.ember.port);
    this.x32 = new X32Client(config.x32.host, config.x32.port);
    this.engine = new BridgeEngine(this.x32, this.ember);

    const app = express();
    app.use(express.json({ limit: '2mb' }));
    this.routes(app);
    app.use(express.static(opts.publicDir, { index: 'index.html', etag: false, maxAge: 0 }));
    this.server = http.createServer(app);
    this.wss = new WebSocketServer({ server: this.server, path: '/ws' });
    this.wss.on('connection', (ws) => {
      ws.send(JSON.stringify({ type: 'snapshot', data: this.snapshot() }));
      ws.send(JSON.stringify({ type: 'log', data: this.logs }));
    });
  }

  log = (level: string, msg: string) => {
    const e = { t: Date.now(), level, msg };
    this.logs.push(e);
    if (this.logs.length > 300) this.logs.splice(0, this.logs.length - 300);
    this.broadcast({ type: 'log', data: [e] });
  };

  private broadcast(obj: unknown): void {
    const s = JSON.stringify(obj);
    for (const c of this.wss.clients) if (c.readyState === WebSocket.OPEN) c.send(s);
  }

  scheduleBroadcast(): void {
    if (this.pendingBroadcast) return;
    this.pendingBroadcast = true;
    setTimeout(() => {
      this.pendingBroadcast = false;
      this.broadcast({ type: 'snapshot', data: this.snapshot() });
    }, 50);
  }

  snapshot() {
    const names: Record<string, string> = {};
    for (const [k, v] of this.x32.names) names[k] = v;
    return {
      version: VERSION,
      sim: !!this.sim,
      armed: this.engine.armed,
      ember: this.ember.status(),
      x32: this.x32.status(),
      connections: { ember: this.config.ember, x32: this.config.x32 },
      mappings: this.config.mappings.map((m) => ({
        ...m,
        targetKey: targetKey(m.target),
        targetLabel: targetLabel(m.target),
        scribble: this.x32.names.get(nameKeyForTarget(m.target)) ?? null,
        status: this.engine.mappingStatus(m),
      })),
      targets: this.engine.targetStatus(),
      names,
      targetRanges: TARGET_RANGES,
      simulator: this.sim ? this.sim.ember.state() : null,
    };
  }

  private persist(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.config.armed = this.engine.armed;
        saveConfigAtomic(this.opts.configFile, this.config);
      } catch (e: any) {
        this.log('error', `config save failed: ${e?.message ?? e}`);
      }
    }, 200);
  }

  private async syncWatches(): Promise<void> {
    const paths = [...new Set(this.config.mappings.map((m) => m.source.path))];
    this.engine.setMappings(this.config.mappings);
    this.x32.setWatched(this.engine.watchedAddresses());
    await this.ember.setWatched(paths);
    this.scheduleBroadcast();
  }

  async start(simPorts?: { ember: number; x32: number }): Promise<void> {
    if (this.opts.sim) {
      const se = new SimEmberProvider(simPorts?.ember ?? 9000, '127.0.0.1');
      const sx = new X32Mock(simPorts?.x32 ?? 10023);
      await se.start();
      await sx.start();
      this.sim = { ember: se, x32: sx };
      this.log('info', `Simulator: Ember+ provider on 127.0.0.1:${simPorts?.ember ?? 9000}, X32 mock on UDP ${sx.port}`);
    }
    this.ember.on('log', this.log);
    this.x32.on('log', this.log);
    this.engine.on('log', this.log);
    this.ember.on('state', () => this.scheduleBroadcast());
    this.ember.on('value', (p: string) => {
      this.engine.onSourceChanged(p);
      this.scheduleBroadcast();
    });
    this.ember.on('connected', () => this.scheduleBroadcast());
    this.x32.on('state', (s: string) => {
      if (s === 'connected') {
        // Force re-send of current desired state after X32 comes back
        const wasArmed = this.engine.armed;
        if (wasArmed) {
          this.engine.armed = false;
          this.engine.setArmed(true);
        }
      }
      this.scheduleBroadcast();
    });
    this.x32.on('names', () => this.scheduleBroadcast());
    this.x32.on('param', () => this.scheduleBroadcast());
    this.engine.on('change', () => this.scheduleBroadcast());

    this.engine.setArmed(this.config.armed);
    this.engine.start();
    this.ember.start();
    this.x32.start();
    await this.syncWatches();
    this.broadcastTimer = setInterval(() => this.broadcast({ type: 'snapshot', data: this.snapshot() }), 250);
  }

  async stop(): Promise<void> {
    if (this.broadcastTimer) clearInterval(this.broadcastTimer);
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.config.armed = this.engine.armed;
      try {
        saveConfigAtomic(this.opts.configFile, this.config);
      } catch {
        /* ignore */
      }
    }
    this.engine.stop();
    await this.ember.stop();
    this.x32.stop();
    this.sim?.ember.stop();
    this.sim?.x32.stop();
    for (const c of this.wss.clients) c.terminate();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  listen(port: number, host = '0.0.0.0'): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        const a = this.server.address();
        resolve(typeof a === 'object' && a ? a.port : port);
      });
    });
  }

  private routes(app: express.Express): void {
    const wrap = (fn: (req: express.Request, res: express.Response) => Promise<unknown> | unknown) => async (req: express.Request, res: express.Response) => {
      try {
        await fn(req, res);
      } catch (e: any) {
        const code = e instanceof ValidationError ? 400 : 500;
        res.status(code).json({ error: e?.message ?? String(e) });
      }
    };

    app.get('/api/health', (_req, res) => {
      res.json({ ok: true, version: VERSION, ember: this.ember.state, x32: this.x32.state, armed: this.engine.armed });
    });
    app.get('/api/state', (_req, res) => res.json(this.snapshot()));
    app.get('/api/log', (_req, res) => res.json(this.logs));

    app.get(
      '/api/ember/tree',
      wrap(async (req, res) => {
        const p = typeof req.query.path === 'string' ? req.query.path : '';
        if (!this.ember.connected) {
          res.status(503).json({ error: 'Ember+ not connected', connected: false, children: [] });
          return;
        }
        try {
          res.json(await this.ember.browse(p));
        } catch (e: any) {
          res.status(404).json({ error: e?.message ?? String(e), children: [] });
        }
      }),
    );

    app.post(
      '/api/mappings',
      wrap(async (req, res) => {
        const m = normalizeMapping(req.body);
        if (this.config.mappings.some((x) => x.id === m.id)) m.id = normalizeMapping({ ...req.body, id: undefined }).id;
        this.config.mappings.push(m);
        this.log('info', `Mapping added: ${m.source.path} -> ${targetLabel(m.target)} (${m.mode})`);
        await this.syncWatches();
        this.persist();
        res.status(201).json(m);
      }),
    );

    app.put(
      '/api/mappings/:id',
      wrap(async (req, res) => {
        const idx = this.config.mappings.findIndex((x) => x.id === req.params.id);
        if (idx < 0) {
          res.status(404).json({ error: 'mapping not found' });
          return;
        }
        const prev = this.config.mappings[idx];
        const m = normalizeMapping({ ...prev, ...req.body, source: { ...prev.source, ...(req.body?.source ?? {}) }, target: req.body?.target ?? prev.target, gate: { ...prev.gate, ...(req.body?.gate ?? {}) }, follow: { ...prev.follow, ...(req.body?.follow ?? {}) }, mute: { ...prev.mute, ...(req.body?.mute ?? {}) } }, prev.id);
        this.config.mappings[idx] = m;
        await this.syncWatches();
        this.engine.refreshAll();
        this.persist();
        res.json(m);
      }),
    );

    app.delete(
      '/api/mappings/:id',
      wrap(async (req, res) => {
        const before = this.config.mappings.length;
        this.config.mappings = this.config.mappings.filter((x) => x.id !== req.params.id);
        if (this.config.mappings.length === before) {
          res.status(404).json({ error: 'mapping not found' });
          return;
        }
        this.log('info', 'Mapping deleted');
        await this.syncWatches();
        this.persist();
        res.json({ ok: true });
      }),
    );

    app.post(
      '/api/mappings/:id/test',
      wrap((req, res) => {
        const action = req.body?.action;
        if (!['open', 'close', 'release'].includes(action)) throw new ValidationError('action must be open, close or release');
        const ok = this.engine.setTest(String(req.params.id), action === 'release' ? null : action);
        if (!ok && action !== 'release') {
          // setTest toggles; for release pass null directly
        }
        if (action === 'release') {
          const m = this.config.mappings.find((x) => x.id === req.params.id);
          if (m) {
            const st = this.engine.mappingStatus(m);
            if (st.test) this.engine.setTest(m.id, st.test);
          }
        }
        this.scheduleBroadcast();
        res.json({ ok: true });
      }),
    );

    app.post(
      '/api/armed',
      wrap((req, res) => {
        this.engine.setArmed(!!req.body?.armed);
        this.persist();
        res.json({ armed: this.engine.armed });
      }),
    );

    app.put(
      '/api/connections',
      wrap(async (req, res) => {
        const c = normalizeConfig({ ...this.config, ember: { ...this.config.ember, ...(req.body?.ember ?? {}) }, x32: { ...this.config.x32, ...(req.body?.x32 ?? {}) }, mappings: this.config.mappings });
        const emberChanged = c.ember.host !== this.config.ember.host || c.ember.port !== this.config.ember.port;
        const x32Changed = c.x32.host !== this.config.x32.host || c.x32.port !== this.config.x32.port;
        this.config.ember = c.ember;
        this.config.x32 = c.x32;
        if (emberChanged) {
          this.log('info', `Ember+ target ${c.ember.host}:${c.ember.port}`);
          await this.ember.reconfigure(c.ember.host, c.ember.port);
        }
        if (x32Changed) {
          this.log('info', `X32 target ${c.x32.host}:${c.x32.port}`);
          this.x32.reconfigure(c.x32.host, c.x32.port);
        }
        this.persist();
        this.scheduleBroadcast();
        res.json({ ember: this.config.ember, x32: this.config.x32 });
      }),
    );

    app.post(
      '/api/reconnect',
      wrap(async (req, res) => {
        const which = req.body?.which ?? 'all';
        if (which === 'ember' || which === 'all') await this.ember.reconfigure(this.config.ember.host, this.config.ember.port);
        if (which === 'x32' || which === 'all') this.x32.reconfigure(this.config.x32.host, this.config.x32.port);
        this.scheduleBroadcast();
        res.json({ ok: true });
      }),
    );

    app.post(
      '/api/sync',
      wrap(async (_req, res) => {
        await this.ember.refresh();
        this.x32.queryNames();
        this.x32.queryWatched();
        this.engine.refreshAll();
        this.log('info', 'Sync');
        this.scheduleBroadcast();
        res.json({ ok: true });
      }),
    );

    app.get('/api/showfile/export', (_req, res) => {
      const name = `ember-x32-showfile-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.json({ ...this.config, armed: this.engine.armed });
    });

    app.post(
      '/api/showfile/import',
      wrap(async (req, res) => {
        const body = req.body?.showfile ?? req.body;
        if (!body || typeof body !== 'object' || !Array.isArray(body.mappings)) throw new ValidationError('showfile must be a JSON object with a mappings array');
        const c = normalizeConfig({ ...body, armed: false });
        const emberChanged = c.ember.host !== this.config.ember.host || c.ember.port !== this.config.ember.port;
        const x32Changed = c.x32.host !== this.config.x32.host || c.x32.port !== this.config.x32.port;
        this.config = c;
        this.engine.setArmed(false);
        if (emberChanged) await this.ember.reconfigure(c.ember.host, c.ember.port);
        if (x32Changed) this.x32.reconfigure(c.x32.host, c.x32.port);
        await this.syncWatches();
        this.persist();
        this.log('info', `Showfile imported: ${c.mappings.length} mappings (BYPASS)`);
        res.json({ ok: true, mappings: c.mappings.length });
      }),
    );

    // Simulator controls (only when --sim)
    app.post(
      '/api/sim/fader',
      wrap((req, res) => {
        if (!this.sim) {
          res.status(404).json({ error: 'simulator not active' });
          return;
        }
        const index = Number(req.body?.index);
        if (req.body?.db !== undefined) this.sim.ember.setFaderDb(index, Number(req.body.db));
        if (req.body?.on !== undefined) this.sim.ember.setOn(index, !!req.body.on);
        this.scheduleBroadcast();
        res.json({ ok: true, simulator: this.sim.ember.state() });
      }),
    );
    app.get('/api/sim/x32', (_req, res) => {
      if (!this.sim) {
        res.status(404).json({ error: 'simulator not active' });
        return;
      }
      res.json({ params: Object.fromEntries(this.sim.x32.params), received: this.sim.x32.received.slice(-500) });
    });
  }
}

export type { Mapping };
