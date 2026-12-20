import path from 'node:path';
import { loadConfig } from './config';
import { BridgeApp } from './server';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(name + '='));
  return eq ? eq.slice(name.length + 1) : undefined;
}

async function main() {
  const sim = process.argv.includes('--sim') || process.env.SIM_MODE === '1';
  const port = Number(arg('--port') ?? process.env.PORT ?? 8088);
  const host = arg('--host') ?? process.env.HOST ?? '0.0.0.0';
  const root = path.resolve(__dirname, '..', '..');
  const configFile = path.resolve(arg('--config') ?? process.env.CONFIG_FILE ?? path.join(root, 'data', sim ? 'sim-config.json' : 'config.json'));
  const config = loadConfig(configFile);
  if (sim) {
    // Default simulator endpoints unless the saved config points elsewhere explicitly via env
    // In simulator mode always talk to the built-in simulators on localhost.
    config.ember = { host: '127.0.0.1', port: Number(process.env.SIM_EMBER_PORT ?? 9000) };
    config.x32 = { host: '127.0.0.1', port: Number(process.env.SIM_X32_PORT ?? 10023) };
  }
  const app = new BridgeApp({ configFile, publicDir: path.join(root, 'public'), sim }, config);
  await app.start({
    ember: Number(process.env.SIM_EMBER_PORT ?? 9000),
    x32: Number(process.env.SIM_X32_PORT ?? 10023),
  });
  const bound = await app.listen(port, host);
  console.log(`ember-x32-bridge ${sim ? '(SIM) ' : ''}listening on http://${host}:${bound}/  config: ${configFile}`);
  const shutdown = async () => {
    await app.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
