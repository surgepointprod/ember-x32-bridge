// Simulated Calrec-style Ember+ provider (S101/Glow) used by --sim and the E2E tests.
// The tree layout here is ONLY a simulation; real Brio paths must be discovered with the tree browser.
import { EmberServer } from 'emberplus-connection';
import { NumberedTreeNodeImpl } from 'emberplus-connection/dist/model/Tree';
import { EmberNodeImpl } from 'emberplus-connection/dist/model/EmberNode';
import { ParameterImpl, ParameterType, ParameterAccess } from 'emberplus-connection/dist/model/Parameter';

export const SIM_STRIPS = ['PxP', 'Color', 'Booth 3', 'Sideline 1', 'Sideline 2', 'FX Left', 'FX Right', 'Ref Mic'];

export interface SimStrip {
  name: string;
  index: number;
  faderNode: any;
  onNode: any;
  faderPath: string; // identifier path
}

export class SimEmberProvider {
  server: EmberServer;
  strips: SimStrip[] = [];
  port: number;

  constructor(port = 9000, address = '0.0.0.0') {
    this.port = port;
    this.server = new EmberServer(port, address);
  }

  async start(): Promise<void> {
    const faders: Record<number, any> = {};
    SIM_STRIPS.forEach((name, idx) => {
      const n = idx + 1;
      const ident = name.replace(/\s+/g, '');
      // Fader as scaled integer: value in 1/10 dB (factor 10), range -1440..100 => -144.0..+10.0 dB
      const fader = new NumberedTreeNodeImpl(
        1,
        new ParameterImpl(ParameterType.Integer, 'Fader', 'Fader Level', -1440, 100, -1440, ParameterAccess.ReadWrite, undefined, undefined, 10),
      );
      const on = new NumberedTreeNodeImpl(2, new ParameterImpl(ParameterType.Boolean, 'On', 'Fader On', false, undefined, undefined, ParameterAccess.ReadWrite));
      const strip = new NumberedTreeNodeImpl(n, new EmberNodeImpl(ident, name), { 1: fader, 2: on });
      faders[n] = strip;
      this.strips.push({ name, index: n, faderNode: fader, onNode: on, faderPath: `SimBrio/Faders/${ident}/Fader` });
    });
    const fadersNode = new NumberedTreeNodeImpl(1, new EmberNodeImpl('Faders', 'Fader Bank'), faders);
    const root = new NumberedTreeNodeImpl(1, new EmberNodeImpl('SimBrio', 'Simulated Brio', true), { 1: fadersNode });
    await this.server.init({ 1: root } as any);
  }

  setFaderDb(index: number, db: number): void {
    const s = this.strips.find((x) => x.index === index);
    if (!s) return;
    const v = Math.round(Math.max(-144, Math.min(10, db)) * 10);
    this.server.update(s.faderNode, { value: v });
  }

  setOn(index: number, on: boolean): void {
    const s = this.strips.find((x) => x.index === index);
    if (!s) return;
    this.server.update(s.onNode, { value: !!on });
  }

  state() {
    return this.strips.map((s) => ({
      index: s.index,
      name: s.name,
      faderPath: s.faderPath,
      onPath: s.faderPath.replace(/\/Fader$/, '/On'),
      db: (s.faderNode.contents.value as number) / 10,
      on: !!s.onNode.contents.value,
    }));
  }

  stop(): void {
    // Drop connected consumers too (discard() only stops listening).
    const clients: any = (this.server as any)._clients;
    if (clients && typeof clients.forEach === 'function') {
      clients.forEach((c: any) => {
        try {
          c._socket?.destroy?.();
          c.socket?.destroy?.();
        } catch {
          /* ignore */
        }
      });
    }
    this.server.discard();
  }
}
