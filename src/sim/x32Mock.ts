// Mock Behringer X32/M32 OSC responder (UDP) for --sim and E2E tests.
import dgram from 'node:dgram';
import { decodePacket, encodeMessage, f, firstNumber, flatten, i, s } from '../osc';

interface Sub {
  address: string;
  port: number;
  lastSeen: number;
}

export class X32Mock {
  sock: dgram.Socket;
  params = new Map<string, number | string>();
  received: { at: number; address: string; value: number | string | undefined; from: string }[] = [];
  private subs: Sub[] = [];
  port: number;

  constructor(port = 10023) {
    this.port = port;
    this.sock = dgram.createSocket('udp4');
    this.seed();
  }

  private seed(): void {
    const pad = (n: number) => String(n).padStart(2, '0');
    const chNames = ['PxP', 'COL', 'BOOTH', 'SL1', 'SL2', 'FX L', 'FX R', 'REF'];
    for (let n = 1; n <= 32; n++) {
      this.params.set(`/ch/${pad(n)}/config/name`, chNames[n - 1] ?? '');
      this.params.set(`/ch/${pad(n)}/mix/fader`, 0);
      this.params.set(`/ch/${pad(n)}/mix/on`, 1);
      for (let b = 1; b <= 16; b++) {
        this.params.set(`/ch/${pad(n)}/mix/${pad(b)}/level`, 0.75);
        this.params.set(`/ch/${pad(n)}/mix/${pad(b)}/on`, 1);
      }
    }
    for (let n = 1; n <= 8; n++) {
      this.params.set(`/auxin/${pad(n)}/config/name`, '');
      this.params.set(`/auxin/${pad(n)}/mix/fader`, 0);
      this.params.set(`/auxin/${pad(n)}/mix/on`, 1);
    }
    for (let n = 1; n <= 16; n++) {
      this.params.set(`/bus/${pad(n)}/config/name`, n <= 2 ? `REM ${n}` : '');
      this.params.set(`/bus/${pad(n)}/mix/fader`, 0.75);
      this.params.set(`/bus/${pad(n)}/mix/on`, 1);
    }
    for (let n = 1; n <= 6; n++) {
      this.params.set(`/mtx/${pad(n)}/config/name`, '');
      this.params.set(`/mtx/${pad(n)}/mix/fader`, 0.75);
      this.params.set(`/mtx/${pad(n)}/mix/on`, 1);
    }
    for (let n = 1; n <= 8; n++) {
      this.params.set(`/dca/${n}/config/name`, n === 1 ? 'TALENT' : '');
      this.params.set(`/dca/${n}/fader`, 0.75);
      this.params.set(`/dca/${n}/on`, 1);
    }
    for (const m of ['st', 'm']) {
      this.params.set(`/main/${m}/config/name`, m === 'st' ? 'PGM' : '');
      this.params.set(`/main/${m}/mix/fader`, 0.75);
      this.params.set(`/main/${m}/mix/on`, 1);
    }
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sock.once('error', reject);
      this.sock.bind(this.port, '0.0.0.0', () => {
        this.port = (this.sock.address() as any).port;
        resolve();
      });
      this.sock.on('message', (msg, rinfo) => this.onMessage(msg, rinfo));
    });
  }

  private reply(address: string, port: number, oscAddr: string, value: number | string): void {
    const arg = typeof value === 'string' ? s(value) : /\/on$/.test(oscAddr) ? i(value) : f(value);
    this.sock.send(encodeMessage(oscAddr, [arg]), port, address);
  }

  private onMessage(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    let msgs;
    try {
      msgs = flatten(decodePacket(msg));
    } catch {
      return;
    }
    for (const m of msgs) {
      if (m.address === '/info') {
        this.sock.send(
          encodeMessage('/info', [s('V2.07'), s('X32-SIM'), s('X32'), s('4.06')]),
          rinfo.port,
          rinfo.address,
        );
        continue;
      }
      if (m.address === '/xremote') {
        const now = Date.now();
        this.subs = this.subs.filter((x) => now - x.lastSeen < 10000);
        const ex = this.subs.find((x) => x.address === rinfo.address && x.port === rinfo.port);
        if (ex) ex.lastSeen = now;
        else this.subs.push({ address: rinfo.address, port: rinfo.port, lastSeen: now });
        continue;
      }
      if (m.args.length === 0) {
        const v = this.params.get(m.address);
        if (v !== undefined) this.reply(rinfo.address, rinfo.port, m.address, v);
        continue;
      }
      const v = firstNumber(m);
      if (v === undefined) continue;
      this.params.set(m.address, v);
      this.received.push({ at: Date.now(), address: m.address, value: v, from: `${rinfo.address}:${rinfo.port}` });
      if (this.received.length > 5000) this.received.splice(0, 2500);
      const now = Date.now();
      for (const sub of this.subs) {
        if (now - sub.lastSeen < 10000 && !(sub.address === rinfo.address && sub.port === rinfo.port)) {
          this.reply(sub.address, sub.port, m.address, v);
        }
      }
    }
  }

  /** Simulate a user moving something on the desk surface. */
  surface(address: string, value: number): void {
    this.params.set(address, value);
    for (const sub of this.subs) this.reply(sub.address, sub.port, address, value);
  }

  get(address: string): number | string | undefined {
    return this.params.get(address);
  }

  stop(): void {
    try {
      this.sock.close();
    } catch {
      /* ignore */
    }
  }
}
