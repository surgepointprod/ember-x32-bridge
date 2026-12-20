import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { decodePacket, encodeMessage, f, firstNumber, firstString, flatten, i } from './osc';
import { allNameAddresses, stripKeyForNameAddress } from './x32targets';
import { floatToDb, quantizeFloat } from './x32curve';

export type X32State = 'disconnected' | 'connecting' | 'connected';

export interface X32Info {
  version?: string;
  name?: string;
  model?: string;
  firmware?: string;
}

const KEEPALIVE_MS = 8000; // /xremote subscription lasts ~10 s
const PROBE_MS = 2000;
const OFFLINE_MS = 12000;

export class X32Client extends EventEmitter {
  host: string;
  port: number;
  state: X32State = 'disconnected';
  info: X32Info = {};
  lastRx = 0;
  names = new Map<string, string>(); // strip key (fader address) -> scribble name
  faders = new Map<string, number>(); // fader/level address -> float
  ons = new Map<string, number>(); // on address -> 0/1
  writes = 0;
  suppressedWrites = 0;

  private sock: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastKeepalive = 0;
  private lastProbe = 0;
  private watched = new Set<string>(); // addresses to poll/track
  private running = false;

  constructor(host: string, port: number) {
    super();
    this.host = host;
    this.port = port;
  }

  get connected(): boolean {
    return this.state === 'connected';
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const sock = dgram.createSocket('udp4');
    this.sock = sock;
    sock.on('message', (msg) => this.onMessage(msg));
    sock.on('error', (e) => this.emit('log', 'error', `X32 socket: ${e.message}`));
    sock.bind(0, () => {
      this.state = 'connecting';
      this.probe();
    });
    this.timer = setInterval(() => this.tick(), 1000);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try {
      this.sock?.close();
    } catch {
      /* ignore */
    }
    this.sock = null;
    this.state = 'disconnected';
  }

  reconfigure(host: string, port: number): void {
    this.stop();
    this.host = host;
    this.port = port;
    this.info = {};
    this.lastRx = 0;
    this.names.clear();
    this.start();
  }

  send(address: string, args: Parameters<typeof encodeMessage>[1] = []): void {
    if (!this.sock || !this.running) return;
    const buf = encodeMessage(address, args);
    this.sock.send(buf, this.port, this.host, (err) => {
      if (err) this.emit('log', 'warn', `X32 send ${address}: ${err.message}`);
    });
  }

  private probe(): void {
    this.lastProbe = Date.now();
    this.send('/info');
    this.send('/xremote');
  }

  private tick(): void {
    const now = Date.now();
    if (now - this.lastProbe >= PROBE_MS && this.state !== 'connected') this.probe();
    if (this.state === 'connected' && now - this.lastKeepalive >= KEEPALIVE_MS) {
      this.lastKeepalive = now;
      this.send('/xremote');
    }
    if (this.state === 'connected' && this.lastRx && now - this.lastRx > OFFLINE_MS) {
      this.state = 'disconnected';
      this.emit('state', this.state);
      this.emit('log', 'warn', `X32 ${this.host}:${this.port} not responding`);
    }
  }

  private onMessage(msg: Buffer): void {
    let msgs;
    try {
      msgs = flatten(decodePacket(msg));
    } catch {
      return;
    }
    this.lastRx = Date.now();
    const wasConnected = this.state === 'connected';
    for (const m of msgs) {
      if (m.address === '/info') {
        const strs = m.args.filter((a) => a.type === 's').map((a: any) => a.value as string);
        this.info = { version: strs[0], name: strs[1], model: strs[2], firmware: strs[3] };
      } else if (m.address.endsWith('/config/name')) {
        const key = stripKeyForNameAddress(m.address);
        const name = firstString(m);
        if (key && name !== undefined) {
          if (this.names.get(key) !== name) {
            this.names.set(key, name);
            this.emit('names');
          }
        }
      } else {
        const v = firstNumber(m);
        if (v === undefined) continue;
        if (/\/(fader|level)$/.test(m.address)) {
          this.faders.set(m.address, v);
          this.emit('param', m.address, v);
        } else if (/\/on$/.test(m.address)) {
          this.ons.set(m.address, v ? 1 : 0);
          this.emit('param', m.address, v);
        }
      }
    }
    if (!wasConnected) {
      this.state = 'connected';
      this.lastKeepalive = Date.now();
      this.emit('state', this.state);
      this.emit('log', 'info', `X32 ${this.info.model ?? ''} ${this.host}:${this.port} connected`.replace(/\s+/g, ' '));
      this.queryNames();
      this.queryWatched();
    }
  }

  queryNames(): void {
    for (const a of allNameAddresses()) this.send(a);
  }

  setWatched(addresses: string[]): void {
    this.watched = new Set(addresses);
    if (this.connected) this.queryWatched();
  }

  queryWatched(): void {
    for (const a of this.watched) this.send(a);
  }

  /** Write a fader/level float. Returns false if not sent. */
  setFader(address: string, value: number): boolean {
    const q = quantizeFloat(value);
    this.faders.set(address, q);
    this.writes++;
    this.send(address, [f(q)]);
    return true;
  }

  setOn(address: string, on: boolean): boolean {
    this.ons.set(address, on ? 1 : 0);
    this.writes++;
    this.send(address, [i(on ? 1 : 0)]);
    return true;
  }

  getFaderDb(address: string): number | null {
    const v = this.faders.get(address);
    return v === undefined ? null : floatToDb(v);
  }

  status() {
    return {
      state: this.state,
      host: this.host,
      port: this.port,
      info: this.info,
      lastRx: this.lastRx || null,
      writes: this.writes,
    };
  }
}
