import { chromium } from 'playwright';
const BASE = process.env.BASE || 'http://localhost:18088/';
const OUT = process.argv[2] || '/workspace/ember-x32-bridge-verify.png';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
const errs = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errs.push(`console.${m.type()}: ${m.text()}`); });
page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
page.on('requestfailed', (r) => errs.push('requestfailed: ' + r.url()));
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };
const state = async () => (await (await fetch(BASE + 'api/state')).json());
const x32 = async () => (await (await fetch(BASE + 'api/sim/x32')).json()).params;
const waitState = async (fn, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const s = await state(); if (fn(s)) return s; await page.waitForTimeout(50); } throw new Error('waitState timeout'); };

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForFunction(() => document.querySelector('#pill-ember').dataset.state === 'connected' && document.querySelector('#pill-x32').dataset.state === 'connected');
check('Brio + X32 pills connected', true);
const fonts = await page.evaluate(async () => { await document.fonts.ready; return { sans: document.fonts.check('13px "IBM Plex Sans"'), mono: document.fonts.check('13px "IBM Plex Mono"'), body: getComputedStyle(document.body).fontFamily }; });
check('IBM Plex Sans / Mono loaded', fonts.sans && fonts.mono && /IBM Plex Sans/.test(fonts.body), JSON.stringify(fonts));
check('Simulator button visible in sim mode', await page.isVisible('#btn-sim'));

// Add mapping via the live Ember+ tree browser
await page.click('#btn-add');
await page.waitForSelector('#dlg-edit[open]');
await page.fill('#form-edit input[name=name]', 'PxP');
await page.click('#edit-browse');
await page.waitForSelector('#dlg-tree[open] .tbranch');
const expand = async (path) => {
  const sel = `#tree .tbranch[data-path="${path}"]`;
  await page.waitForSelector(sel);
  await page.click(`${sel} > .tnode .tw`);
  await page.waitForSelector(`${sel} > .tkids .tbranch`);
};
await expand('SimBrio');
await expand('SimBrio/Faders');
await expand('SimBrio/Faders/PxP');
const meta = await page.textContent('#tree .tbranch[data-path="SimBrio/Faders/PxP/Fader"] > .tnode .meta');
check('Tree shows Glow metadata (type, factor, min/max)', /integer/.test(meta) && /factor 10/.test(meta) && /-1440/.test(meta), meta.trim());
await page.screenshot({ path: '/tmp/exb/tree.png' });
await page.click('#tree .tbranch[data-path="SimBrio/Faders/PxP/Fader"] > .tnode [data-use]');
await page.waitForSelector('#dlg-tree', { state: 'hidden' });
check('Tree pick fills source path', (await page.inputValue('#form-edit input[name=path]')) === 'SimBrio/Faders/PxP/Fader');
await page.selectOption('#form-edit select[name=ttype]', 'ch');
await page.selectOption('#form-edit select[name=tindex]', '1');
await page.check('#form-edit input[name=g_controlMute]');
await page.screenshot({ path: '/tmp/exb/edit.png' });
await page.click('#form-edit button[type=submit]');
await page.waitForSelector('#map-body tr');
let s = await waitState((s) => s.mappings.length === 1);
check('Mapping row created', (await page.locator('#map-body tr').count()) === 1);
await page.waitForFunction(() => /PxP/.test(document.querySelector('#map-body tr').textContent));
const rowText = await page.textContent('#map-body tr');
check('Row shows X32 scribble name from desk', /CH 01/.test(rowText) && /PxP/.test(rowText), rowText.replace(/\s+/g, ' ').trim());

// second mapping via tree from the top bar (Color -> CH 02), follow mode
await page.click('#btn-browse');
await page.waitForSelector('#dlg-tree[open] .tbranch');
await expand('SimBrio'); await expand('SimBrio/Faders'); await expand('SimBrio/Faders/Color');
await page.click('#tree .tbranch[data-path="SimBrio/Faders/Color/Fader"] > .tnode [data-use]');
await page.waitForSelector('#dlg-edit[open]');
await page.selectOption('#form-edit select[name=tindex]', '2');
await page.click('#form-edit button[type=submit]');
await waitState((s) => s.mappings.length === 2);

// third: Booth 3 Fader On (boolean) -> DCA 1 mute follow, via manual path
await page.click('#btn-add');
await page.fill('#form-edit input[name=path]', 'SimBrio/Faders/Booth3/On');
await page.selectOption('#form-edit select[name=mode]', 'mute');
await page.selectOption('#form-edit select[name=ttype]', 'dca');
await page.selectOption('#form-edit select[name=tindex]', '1');
await page.click('#form-edit button[type=submit]');
await waitState((s) => s.mappings.length === 3);

// fourth: Sideline 1 -> CH 04 send to bus 01, follow
await page.click('#btn-add');
await page.fill('#form-edit input[name=name]', 'SL1 > Bus 1');
await page.fill('#form-edit input[name=path]', 'SimBrio/Faders/Sideline1/Fader');
await page.selectOption('#form-edit select[name=mode]', 'follow');
await page.selectOption('#form-edit select[name=ttype]', 'ch_send');
await page.selectOption('#form-edit select[name=tindex]', '4');
await page.selectOption('#form-edit select[name=tsend]', '1');
await page.click('#form-edit button[type=submit]');
await waitState((s) => s.mappings.length === 4);
await page.waitForFunction(() => document.querySelectorAll('#map-body tr').length === 4);
check('Four mappings added through the GUI', (await page.locator('#map-body tr').count()) === 4);

// Arm
check('Starts in BYPASS', (await page.getAttribute('#btn-arm', 'data-armed')) === 'false');
await page.click('#btn-arm');
await waitState((s) => s.armed);
await page.waitForFunction(() => document.querySelector('#arm-label').textContent === 'ARMED');
check('Master ARMED', (await page.textContent('#arm-label')) === 'ARMED');

// Simulator drawer: move PxP fader up
await page.click('#btn-sim');
await page.waitForSelector('#sim-drawer:not([hidden]) .sim-strip');
const setSim = async (index, value) => {
  const r = page.locator(`.sim-strip[data-index="${index}"] input[type=range]`);
  await r.fill(String(value)); // real user-like input on the range slider
  await page.waitForTimeout(150);
};
await setSim(1, 0);
await waitState((s) => s.targets['/ch/01/mix/fader']?.fader === 0.75);
let p = await x32();
check('Sim Brio PxP open -> X32 CH 01 fader 0.75 (0 dB)', p['/ch/01/mix/fader'] === 0.75 && p['/ch/01/mix/on'] === 1, JSON.stringify({ f: p['/ch/01/mix/fader'], on: p['/ch/01/mix/on'] }));
await page.waitForFunction(() => /OPEN/.test(document.querySelector('#map-body tr').textContent));
check('Row shows OPEN and 0.0 dB', /OPEN/.test(await page.textContent('#map-body tr')) && /0\.0 dB/.test(await page.textContent('#map-body tr [data-role=tgtdb]')));

await setSim(2, -20);
await setSim(4, -30);
await page.click('.sim-strip[data-index="3"] .sim-on');
await waitState((s) => Math.abs((s.targets['/ch/02/mix/fader']?.fader ?? 0) - 0.75) < 0.002);
await page.waitForTimeout(400);
p = await x32();
check('Gate Color -20 dB -> X32 CH 02 open', p['/ch/02/mix/fader'] === 0.75);
check('Follow Sideline 1 -30 dB -> CH 04 send Bus 01 = 0.25', Math.abs(p['/ch/04/mix/01/level'] - 0.25) < 0.002, String(p['/ch/04/mix/01/level']));
check('Mute follow Booth 3 On -> DCA 1 on', p['/dca/1/on'] === 1);

await page.screenshot({ path: OUT, fullPage: true });

// close PxP
await setSim(1, -100);
await waitState((s) => s.targets['/ch/01/mix/fader']?.fader === 0);
p = await x32();
check('Sim Brio PxP closed -> X32 CH 01 fader 0 (-inf) and muted', p['/ch/01/mix/fader'] === 0 && p['/ch/01/mix/on'] === 0, JSON.stringify({ f: p['/ch/01/mix/fader'], on: p['/ch/01/mix/on'] }));
await page.waitForFunction(() => /CLOSED/.test(document.querySelector('#map-body tr').textContent));
await page.screenshot({ path: '/tmp/exb/closed.png', fullPage: true });

// BYPASS blocks writes
await page.click('#btn-arm');
await waitState((s) => !s.armed);
await setSim(1, 0);
await page.waitForTimeout(700);
p = await x32();
check('BYPASS: source opens but X32 CH 01 stays closed', p['/ch/01/mix/fader'] === 0);
await page.click('#btn-arm');
await waitState((s) => s.targets['/ch/01/mix/fader']?.fader === 0.75);
check('Re-ARM re-syncs X32 CH 01 open', true);

// Test buttons
await setSim(1, -100);
await waitState((s) => s.targets['/ch/01/mix/fader']?.fader === 0);
await page.click('#map-body tr:first-child [data-act=test-open]');
await waitState((s) => s.targets['/ch/01/mix/fader']?.fader === 0.75);
check('Test Open opens X32 CH 01', true);
await page.click('#map-body tr:first-child [data-act=test-open]'); // release
await waitState((s) => s.targets['/ch/01/mix/fader']?.fader === 0);
check('Releasing test returns to source state', true);

// Settings dialog
await page.click('#btn-settings');
await page.waitForSelector('#dlg-settings[open]');
check('Settings shows connection hosts', (await page.inputValue('#form-settings input[name=emberHost]')) === '127.0.0.1');
await page.screenshot({ path: '/tmp/exb/settings.png' });
await page.click('#dlg-settings [data-close]');

// Export
const dl = page.waitForEvent('download');
await page.click('#btn-export');
const d = await dl;
check('Showfile export downloads JSON', /showfile.*\.json$/.test(d.suggestedFilename()), d.suggestedFilename());

// emoji / caption audit
const txt = await page.evaluate(() => document.body.innerText);
const emoji = txt.match(/\p{Extended_Pictographic}/gu) || [];
check('No emoji in rendered UI text', emoji.length === 0, emoji.join(''));

check('Zero console errors/warnings, page errors, failed requests', errs.length === 0, errs.join(' | '));
await browser.close();
const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length ? 1 : 0);
