# ember-x32-bridge

Bridges **Ember+** parameters on a **Calrec Brio** to **OSC** faders/mutes on a **Behringer X32 / M32**, for REMI sports broadcasting: X32 faders open and close automatically by following a fader (or any parameter) on the Calrec. A web GUI maps which Ember+ source controls which X32 target.

- Ember+ consumer over S101/Glow (`emberplus-connection`, Sofie), default TCP **9000**, automatic reconnect with backoff and re-subscription of every mapped path.
- **Live Ember+ Tree Browser**: reads the console's real parameter tree on demand and shows Glow metadata (`identifier`, `description`, `parameterType`, `factor`, `minimum`, `maximum`, `access`, live value). No Calrec paths are hard-coded; pick any parameter in the tree or type a path (identifier path `A/B/C` or numbered path `1/2/3`).
- Scaled integer parameters are normalised (`value / factor`) automatically. Per-mapping value mode: `auto`, `db`, `float`, `bool`, `raw`.
- X32/M32 OSC over UDP, default port **10023**: `/info` on connect, `/xremote` every 8 s, scribble-strip names queried for CH/AUX/BUS/MTX/DCA/MAIN, exact 4-segment fader taper (`0` = -inf, `0.0625` = -60 dB, `0.25` = -30 dB, `0.5` = -10 dB, `0.75` = 0 dB, `1.0` = +10 dB).
- Targets: `ch` 1–32, `auxin` 1–8, `bus` 1–16, `mtx` 1–6, `dca` 1–8, `main_st`, `main_m`, `ch_send` (CH 1–32 to BUS 1–16).
- Modes per mapping:
  - **Gate (Open/Close)**: `openThresholdDb` (-60), `hysteresisDb` (3), `holdMs` (150), `openLevelDb` (0), `closedLevelDb` (-90 = -inf), `fadeInMs` (40), `fadeOutMs` (80), `controlMute`, `invert`.
  - **Follow (proportional)**: source dB to target dB with `offsetDb`, `minDb`, `maxDb`, ~30 Hz.
  - **Mute follow**: source state/threshold to `/on`, optional `invert`.
- Many-to-one arbitration on the same X32 target: OR / highest-wins (open while any enabled source is open; highest requested level wins).
- Smooth ramps interpolated on a 20 ms tick.
- Master **ARMED / BYPASS** (BYPASS stops all X32 writes while monitoring stays live), per-mapping **Test Open / Test Close**.
- Atomic JSON config (`data/config.json`), showfile export/import (imports land in BYPASS).
- **Simulator mode** (`--sim` / `SIM_MODE=1`): built-in Ember+ S101/Glow provider with a simulated Brio fader bank (PxP, Color, Booth 3, Sideline 1, Sideline 2, FX Left, FX Right, Ref Mic; Fader dB + Fader On) and a UDP mock X32, plus a Simulator drawer in the GUI.

## Requirements

Node.js 20 or newer (developed on Node 24).

## Quick start

### Offline demo (simulator)

```bash
npm ci
npm run build
npm run sim          # or: SIM_MODE=1 npm start   /   node dist/src/index.js --sim
```

Open http://localhost:8088/ , click **Simulator**, add mappings (use **Ember+ Tree** to pick e.g. `SimBrio/Faders/PxP/Fader`), switch to **ARMED**, then move the simulated Brio faders.

### Real hardware

```bash
npm ci
npm run build
npm start
```

Open http://<host>:8088/ , go to **Settings**, enter the Brio Ember+ host (port 9000) and the X32/M32 host (port 10023). The bridge starts in **BYPASS**; arm it once mappings are checked.

Options: `--port 8088` / `PORT`, `--host 0.0.0.0` / `HOST`, `--config <file>` / `CONFIG_FILE`. The X32 must be reachable over UDP 10023 and the Brio Ember+ provider over TCP 9000.

## macOS

```bash
brew install node
git clone https://github.com/surgepointprod/ember-x32-bridge.git
cd ember-x32-bridge
npm ci && npm run build
npm start
```

## Linux

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -   # or use distro Node >= 20
sudo apt-get install -y nodejs git
git clone https://github.com/surgepointprod/ember-x32-bridge.git
cd ember-x32-bridge
npm ci && npm run build
npm start
```

## Proxmox LXC (Debian/Ubuntu) + systemd

```bash
apt-get update && apt-get install -y git curl
curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && apt-get install -y nodejs

useradd --system --home /opt/ember-x32-bridge --shell /usr/sbin/nologin ember-bridge
git clone https://github.com/surgepointprod/ember-x32-bridge.git /opt/ember-x32-bridge
cd /opt/ember-x32-bridge && npm ci && npm run build
mkdir -p /var/lib/ember-x32-bridge
chown -R ember-bridge:ember-bridge /opt/ember-x32-bridge /var/lib/ember-x32-bridge

cp deploy/ember-x32-bridge.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now ember-x32-bridge
journalctl -fu ember-x32-bridge
```

The UI is then at `http://<container-ip>:8088/`. Updating: `git pull && npm ci && npm run build && systemctl restart ember-x32-bridge`.

## HTTP / WebSocket API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | health |
| GET | `/api/state` | full snapshot |
| GET | `/api/ember/tree?path=` | live Ember+ children of a path (empty = root) with Glow metadata |
| POST | `/api/mappings` | create mapping |
| PUT | `/api/mappings/:id` | update mapping |
| DELETE | `/api/mappings/:id` | delete mapping |
| POST | `/api/mappings/:id/test` | `{action: open \| close \| release}` |
| POST | `/api/armed` | `{armed: true \| false}` |
| PUT | `/api/connections` | `{ember:{host,port}, x32:{host,port}}` |
| POST | `/api/reconnect` | `{which: ember \| x32 \| all}` |
| POST | `/api/sync` | re-read Ember+ values, X32 names and targets |
| GET | `/api/showfile/export` | download showfile JSON |
| POST | `/api/showfile/import` | import showfile JSON |
| POST | `/api/sim/fader` | simulator only: `{index, db?, on?}` |
| GET | `/api/sim/x32` | simulator only: mock X32 parameters and received writes |
| WS | `/ws` | snapshots + event log |

## Tests

```bash
npm test            # unit tests + real-protocol E2E (Ember+ provider -> client -> engine -> UDP OSC -> mock X32)
npm run build && npm run sim &
node test/verify-ui.mjs /workspace/ember-x32-bridge-verify.png   # Playwright UI verification (uses /usr/bin/google-chrome)
```
