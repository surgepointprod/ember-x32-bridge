import { EventEmitter } from 'node:events';
import { EmberClient } from 'emberplus-connection';
import type { EmberElement } from 'emberplus-connection/dist/model/EmberElement';
import type { NumberedTreeNode, TreeElement } from 'emberplus-connection/dist/model/Tree';
import { Parameter } from 'emberplus-connection/dist/model/Parameter';

type Node = NumberedTreeNode<EmberElement>;

export interface EmberParamInfo {
  numberPath: string; // e.g. 1.2.3
  idPath: string; // identifier path, e.g. Brio/Faders/PxP/Fader
  identifier?: string;
  description?: string;
  type: string; // element type: parameter, node, function, matrix
  parameterType?: string; // integer, real, boolean, enum, string ...
  factor?: number;
  minimum?: number | null;
  maximum?: number | null;
  access?: string;
  format?: string;
  enumeration?: string;
  value?: number | string | boolean | null;
  scaledValue?: number | null; // value / factor when factor present
  isOnline?: boolean;
  hasChildren: boolean;
}

export interface SourceValue {
  raw: number | string | boolean | null;
  parameterType?: string;
  factor?: number;
  identifier?: string;
  description?: string;
  numberPath: string;
  updatedAt: number;
}

export type EmberState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

const DELIM = '/';

function contents(n: TreeElement<EmberElement> | undefined): any {
  return n ? (n.contents as any) : undefined;
}

function isParam(n: TreeElement<EmberElement> | undefined): boolean {
  return !!n && (n.contents as any).type === 'PARAMETER';
}

function segName(n: Node): string {
  const c = contents(n);
  return c.identifier || c.description || String(n.number);
}

function timeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export class EmberSource extends EventEmitter {
  host: string;
  port: number;
  state: EmberState = 'disconnected';
  lastError: string | null = null;
  connectedSince: number | null = null;
  reconnects = 0;

  private client: EmberClient | null = null;
  private wanted = false;
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private watched = new Map<string, SourceValue | null>(); // configured path -> last value
  private resolved = new Map<string, { node: Node; numberPath: string; parentPath: string | null; parent: Node | null }>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(host: string, port: number) {
    super();
    this.host = host;
    this.port = port;
  }

  get connected(): boolean {
    return this.state === 'connected' && !!this.client?.connected;
  }

  start(): void {
    this.wanted = true;
    void this.connectOnce();
  }

  async stop(): Promise<void> {
    this.wanted = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const c = this.client;
    this.client = null;
    if (c) {
      try {
        c.discard();
      } catch {
        /* ignore */
      }
    }
    this.setState('disconnected');
  }

  async reconfigure(host: string, port: number): Promise<void> {
    this.host = host;
    this.port = port;
    await this.stop();
    this.attempt = 0;
    this.start();
  }

  private setState(s: EmberState): void {
    if (this.state !== s) {
      this.state = s;
      this.emit('state', s);
    }
  }

  private scheduleReconnect(): void {
    if (!this.wanted || this.retryTimer) return;
    const delay = Math.min(10000, 500 * 2 ** Math.min(this.attempt, 5));
    this.attempt++;
    this.setState('reconnecting');
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connectOnce();
    }, delay);
  }

  private async connectOnce(): Promise<void> {
    if (!this.wanted) return;
    if (this.client) {
      try {
        this.client.discard();
      } catch {
        /* ignore */
      }
      this.client = null;
    }
    this.resolved.clear();
    this.setState(this.attempt > 0 ? 'reconnecting' : 'connecting');
    const client = new EmberClient(this.host, this.port, 3000);
    this.client = client;
    client.on('error', (e: Error) => {
      this.lastError = e?.message ?? String(e);
    });
    client.on('disconnected', () => {
      if (this.client !== client) return;
      this.client = null;
      this.connectedSince = null;
      this.reconnects++;
      try {
        client.discard();
      } catch {
        /* ignore */
      }
      this.emit('log', 'warn', `Ember+ disconnected from ${this.host}:${this.port}`);
      this.scheduleReconnect();
      if (!this.wanted) this.setState('disconnected');
    });
    try {
      const res = await timeout(Promise.resolve(client.connect()), 6000, 'Ember+ connect');
      if (res instanceof Error) throw res;
      if (this.client !== client) return;
      // Load root directory
      await timeout(this.rootDirectory(client), 6000, 'Ember+ root directory');
      this.attempt = 0;
      this.lastError = null;
      this.connectedSince = Date.now();
      this.setState('connected');
      this.emit('log', 'info', `Ember+ connected to ${this.host}:${this.port}`);
      await this.resubscribeAll();
      this.emit('connected');
    } catch (e: any) {
      this.lastError = e?.message ?? String(e);
      if (this.client === client) {
        this.client = null;
        try {
          client.discard();
        } catch {
          /* ignore */
        }
      }
      this.scheduleReconnect();
    }
  }

  private async rootDirectory(client: EmberClient): Promise<void> {
    const req = await client.getDirectory(client.tree as any);
    if (!req.sentOk) throw new Error('Ember+ root getDirectory not sent');
    if (req.response) await req.response;
  }

  /** Serialize tree operations so concurrent browser + subscription requests don't interleave badly. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private splitPath(p: string): string[] {
    const d = p.includes(DELIM) ? DELIM : '.';
    return p
      .split(d)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  private findChild(coll: any, seg: string): Node | undefined {
    if (!coll) return undefined;
    const vals = Object.values(coll) as Node[];
    const byNum = /^\d+$/.test(seg) ? vals.find((v) => v.number === Number(seg)) : undefined;
    return (
      vals.find((v) => contents(v).identifier === seg) ??
      vals.find((v) => contents(v).description === seg) ??
      byNum
    );
  }

  private async childrenOf(client: EmberClient, node: Node | null): Promise<any> {
    if (node === null) {
      if (!client.tree || Object.keys(client.tree).length === 0) await this.rootDirectory(client);
      return client.tree;
    }
    if (!node.children || Object.keys(node.children).length === 0) {
      const req = await client.getDirectory(node);
      if (req.response) {
        try {
          await timeout(req.response, 4000, 'Ember+ getDirectory');
        } catch {
          /* provider may not answer; use whatever is cached */
        }
      }
    }
    return node.children;
  }

  /** Resolve a slash path (numbered, identifier or description segments) to a node. */
  private async resolve(
    client: EmberClient,
    p: string,
  ): Promise<{ node: Node | null; numberPath: string[]; idPath: string[] } | undefined> {
    const segs = this.splitPath(p);
    let cur: Node | null = null;
    const numberPath: string[] = [];
    const idPath: string[] = [];
    for (const seg of segs) {
      const coll = await this.childrenOf(client, cur);
      const next = this.findChild(coll, seg);
      if (!next) return undefined;
      cur = next;
      numberPath.push(String(next.number));
      idPath.push(segName(next));
    }
    return { node: cur, numberPath, idPath };
  }

  private info(node: Node, numberPath: string[], idPath: string[]): EmberParamInfo {
    const c = contents(node);
    const type = String(c.type ?? '').toLowerCase();
    const out: EmberParamInfo = {
      numberPath: numberPath.join(DELIM),
      idPath: idPath.join(DELIM),
      identifier: c.identifier,
      description: c.description,
      type,
      hasChildren: type === 'node' || type === 'matrix' || !!(node.children && Object.keys(node.children).length),
    };
    if (isParam(node)) {
      const p = c as Parameter;
      out.parameterType = p.parameterType ? String(p.parameterType).toLowerCase() : undefined;
      if (p.factor !== undefined) out.factor = p.factor;
      if (p.minimum !== undefined) out.minimum = p.minimum as any;
      if (p.maximum !== undefined) out.maximum = p.maximum as any;
      if (p.access !== undefined) out.access = String(p.access).toLowerCase();
      if (p.format !== undefined) out.format = p.format;
      if (p.enumeration !== undefined) out.enumeration = p.enumeration;
      out.value = normalizeValue(p.value);
      out.scaledValue = scaleValue(p.value, p.factor);
      if (p.isOnline !== undefined) out.isOnline = p.isOnline;
      out.hasChildren = false;
    } else if (c.isOnline !== undefined) {
      out.isOnline = c.isOnline;
    }
    return out;
  }

  /** Browse children of a path ('' = root). */
  async browse(p: string): Promise<{ path: string; connected: boolean; node?: EmberParamInfo; children: EmberParamInfo[] }> {
    const client = this.client;
    if (!client || !this.connected) return { path: p, connected: false, children: [] };
    return this.enqueue(async () => {
      const r = await this.resolve(client, p);
      if (!r) throw new Error(`Ember+ path not found: ${p}`);
      const coll = await this.childrenOf(client, r.node);
      // For parameters request the value explicitly (some providers only answer getDirectory on the parameter)
      if (r.node && isParam(r.node)) {
        try {
          const req = await client.getDirectory(r.node);
          if (req.response) await timeout(req.response, 2000, 'Ember+ parameter getDirectory');
        } catch {
          /* ignore */
        }
      }
      const kids = (Object.values(coll ?? {}) as Node[]).filter((k) => (k.contents as any)?.type !== 'COMMAND');
      kids.sort((a, b) => a.number - b.number);
      const children = kids.map((k) => this.info(k, [...r.numberPath, String(k.number)], [...r.idPath, segName(k)]));
      const node = r.node ? this.info(r.node, r.numberPath, r.idPath) : undefined;
      return { path: p, connected: true, node, children };
    });
  }

  /** Set the list of source paths to watch. Resolves + subscribes new ones. */
  async setWatched(paths: string[]): Promise<void> {
    const want = new Set(paths);
    for (const k of [...this.watched.keys()]) if (!want.has(k)) this.watched.delete(k);
    for (const k of want) if (!this.watched.has(k)) this.watched.set(k, null);
    if (this.connected) await this.resubscribeAll();
  }

  getValue(p: string): SourceValue | null {
    return this.watched.get(p) ?? null;
  }

  private async resubscribeAll(): Promise<void> {
    const client = this.client;
    if (!client || !this.connected) return;
    await this.enqueue(async () => {
      this.resolved.clear();
      for (const p of this.watched.keys()) {
        try {
          await this.subscribePath(client, p);
        } catch (e: any) {
          this.watched.set(p, null);
          this.emit('log', 'warn', `Ember+ subscribe ${p}: ${e?.message ?? e}`);
          this.emit('value', p, null);
        }
      }
    });
  }

  private async subscribePath(client: EmberClient, p: string): Promise<void> {
    const r = await this.resolve(client, p);
    if (!r || !r.node) throw new Error('path not found');
    if (!isParam(r.node)) throw new Error('path is not a parameter');
    const node = r.node;
    const numberPath = r.numberPath.join('.');
    const parent = (node.parent && 'number' in (node.parent as any) ? (node.parent as Node) : null) ?? null;
    const parentPath = parent ? r.numberPath.slice(0, -1).join('.') : null;
    this.resolved.set(p, { node, numberPath, parentPath, parent });

    // Register a value-change callback on the parameter. The library keys callbacks by the
    // numbered path and invokes them whenever the provider reports that element.
    await client.getElementByPath(numberPath, () => this.onTreeChange(client));
    // Streamed parameters (streamIdentifier) deliver updates only to subscribers.
    try {
      await client.subscribe(node);
    } catch {
      /* ignore */
    }
    // Ask for the current value.
    try {
      const req = await client.getDirectory(node);
      if (req.response) await timeout(req.response, 2000, 'Ember+ value getDirectory');
    } catch {
      /* ignore */
    }
    this.publish(p);
  }

  private onTreeChange(_client: EmberClient): void {
    for (const p of this.resolved.keys()) this.publish(p);
  }

  private publish(p: string): void {
    const res = this.resolved.get(p);
    if (!res || !this.watched.has(p)) return;
    const c = contents(res.node) as Parameter;
    const v: SourceValue = {
      raw: normalizeValue(c.value),
      parameterType: c.parameterType ? String(c.parameterType).toLowerCase() : undefined,
      factor: c.factor,
      identifier: c.identifier,
      description: c.description,
      numberPath: res.numberPath,
      updatedAt: Date.now(),
    };
    const prev = this.watched.get(p);
    if (prev && prev.raw === v.raw && prev.factor === v.factor && prev.parameterType === v.parameterType) return;
    this.watched.set(p, v);
    this.emit('value', p, v);
  }

  /** Re-read all watched values (used by Sync). */
  async refresh(): Promise<void> {
    if (this.connected) await this.resubscribeAll();
  }

  status() {
    return {
      state: this.state,
      host: this.host,
      port: this.port,
      lastError: this.lastError,
      connectedSince: this.connectedSince,
      reconnects: this.reconnects,
      watched: this.watched.size,
    };
  }
}

export function normalizeValue(v: unknown): number | string | boolean | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return v;
  if (Buffer.isBuffer(v)) return v.toString('hex');
  if (typeof v === 'object' && typeof (v as any).toNumber === 'function') return (v as any).toNumber();
  const n = Number(v);
  return Number.isFinite(n) ? n : String(v);
}

export function scaleValue(v: unknown, factor?: number): number | null {
  const n = normalizeValue(v);
  if (typeof n === 'boolean') return n ? 1 : 0;
  const num = typeof n === 'string' ? Number(n) : n;
  if (typeof num !== 'number' || !Number.isFinite(num)) return null;
  return factor && factor !== 0 ? num / factor : num;
}
