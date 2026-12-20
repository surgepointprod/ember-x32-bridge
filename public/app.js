/* Ember+ / X32 Bridge UI */
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  let S = null;
  let editingId = null;
  let treePickTarget = 'new'; // 'new' | 'edit'
  const logs = [];

  const TARGET_LABELS = { ch: 'CH', auxin: 'AUX IN', bus: 'BUS', mtx: 'MTX', dca: 'DCA', main_st: 'MAIN ST', main_m: 'MAIN M', ch_send: 'CH SEND > BUS' };
  const MODE_LABELS = { gate: 'GATE', follow: 'FOLLOW', mute: 'MUTE' };

  async function api(method, url, body) {
    const res = await fetch(url, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    const txt = await res.text();
    let data = null;
    try { data = txt ? JSON.parse(txt) : null; } catch { data = { error: txt }; }
    if (!res.ok) throw new Error((data && data.error) || `${res.status}`);
    return data;
  }

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const db = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v <= -90 ? '-∞' : (v > 0 ? '+' : '') + v.toFixed(d));
  const pad = (n) => String(n).padStart(2, '0');

  // ---------- websocket ----------
  function connectWs() {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === 'snapshot') { S = m.data; render(); }
      else if (m.type === 'log') { logs.push(...m.data); if (logs.length > 300) logs.splice(0, logs.length - 300); renderLog(); }
    };
    ws.onclose = () => setTimeout(connectWs, 1500);
  }

  // ---------- rendering ----------
  function pillState(st) { return st === 'connected' ? 'connected' : st === 'connecting' || st === 'reconnecting' ? 'reconnecting' : 'disconnected'; }

  function render() {
    if (!S) return;
    $('#ver').textContent = 'v' + S.version;
    const pe = $('#pill-ember');
    pe.dataset.state = pillState(S.ember.state);
    $('#pill-ember-v').textContent = `${S.ember.host}:${S.ember.port}` + (S.ember.state !== 'connected' ? `  ${S.ember.state.toUpperCase()}` : '');
    pe.title = `Calrec Brio Ember+ ${S.ember.host}:${S.ember.port} — ${S.ember.state}${S.ember.lastError ? ' — ' + S.ember.lastError : ''}`;
    const px = $('#pill-x32');
    px.dataset.state = pillState(S.x32.state);
    const model = S.x32.info && S.x32.info.model ? S.x32.info.model + ' ' : '';
    $('#pill-x32-v').textContent = `${model}${S.x32.host}:${S.x32.port}` + (S.x32.state !== 'connected' ? `  ${S.x32.state.toUpperCase()}` : '');
    const arm = $('#btn-arm');
    arm.dataset.armed = String(!!S.armed);
    $('#arm-label').textContent = S.armed ? 'ARMED' : 'BYPASS';
    $('#btn-sim').hidden = !S.sim;
    renderMappings();
    if (S.sim && !$('#sim-drawer').hidden) renderSim();
    const tc = $('#tree-conn');
    if (tc) { tc.dataset.state = pillState(S.ember.state); $('#tree-conn-v').textContent = `${S.ember.host}:${S.ember.port}`; }
  }

  function paramsText(m) {
    if (m.mode === 'gate') {
      const g = m.gate;
      return `<div><b>${db(g.openThresholdDb)}</b> / ${g.hysteresisDb} dB · hold ${g.holdMs} ms</div><div><b>${db(g.openLevelDb)}</b> / <b>${db(g.closedLevelDb)}</b> dB · ${g.fadeInMs}/${g.fadeOutMs} ms${g.controlMute ? ' · mute' : ''}${g.invert ? ' · inv' : ''}</div>`;
    }
    if (m.mode === 'follow') {
      const f = m.follow;
      return `<div>offset ${f.offsetDb > 0 ? '+' : ''}${f.offsetDb} dB</div><div><b>${db(f.minDb)}</b> … <b>${db(f.maxDb)}</b> dB</div>`;
    }
    const u = m.mute;
    return `<div><b>${db(u.openThresholdDb)}</b> / ${u.hysteresisDb} dB · hold ${u.holdMs} ms${u.invert ? ' · inv' : ''}</div>`;
  }

  function stateBadge(s) {
    const map = { open: 'OPEN', closed: 'CLOSED', hold: 'HOLD', 'test-open': 'TEST OPEN', 'test-close': 'TEST CLOSED', follow: 'FOLLOW', unknown: '—', ramping: 'RAMP' };
    return `<span class="badge" data-s="${esc(s)}">${map[s] ?? esc(String(s).toUpperCase())}</span>`;
  }

  function renderMappings() {
    const body = $('#map-body');
    const ms = S.mappings;
    $('#map-count').textContent = ms.length ? String(ms.length) : '';
    $('#map-empty').hidden = ms.length > 0;
    const rows = ms.map((m) => {
      const st = m.status;
      const t = S.targets[m.targetKey] || {};
      const f = t.fader;
      const pct = f === null || f === undefined ? 0 : Math.round(f * 1000) / 10;
      const tState = t.state || 'idle';
      const muted = t.on === false;
      return `<tr data-id="${esc(m.id)}" class="${m.enabled ? '' : 'disabled'}">
        <td><label class="switch" title="Enabled"><input type="checkbox" data-act="enable" ${m.enabled ? 'checked' : ''}><i></i></label></td>
        <td>
          <div class="l1"><span class="src-name">${esc(m.name || m.source.label || '')}</span>${stateBadge(st.state)}</div>
          <div class="l1"><span class="path" title="${esc(m.source.path)}">${esc(m.source.path)}</span><span class="val" data-role="srcval">${esc(st.source.display)}</span>${m.source.valueMode !== 'auto' ? `<span class="path">[${esc(m.source.valueMode)}]</span>` : ''}</div>
        </td>
        <td><span class="mode">${MODE_LABELS[m.mode]}</span></td>
        <td>
          <div class="l1"><span class="tgt-label">${esc(m.targetLabel)}</span><span class="scribble">${esc(m.scribble || '')}</span>${muted ? '<span class="mute-flag">MUTE</span>' : ''}${tState === 'ramping' || tState === 'hold' ? stateBadge(tState) : ''}</div>
          <div class="tgt-row"><div class="meter"><i style="width:${pct}%"></i></div><span class="val" data-role="tgtdb">${db(t.db)} dB</span><span class="path">${esc(m.targetKey)}</span></div>
        </td>
        <td class="params" title="Threshold / hysteresis · hold ms · open / closed level · fade in/out">${paramsText(m)}</td>
        <td><div class="rowbtns"><button class="small" data-act="test-open" aria-pressed="${st.test === 'open'}">Open</button><button class="small" data-act="test-close" aria-pressed="${st.test === 'close'}">Close</button></div></td>
        <td><div class="rowbtns"><button class="small" data-act="edit">Edit</button><button class="small" data-act="delete">Delete</button></div></td>
      </tr>`;
    });
    body.innerHTML = rows.join('');
  }

  function renderLog() {
    const el = $('#log-body');
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
    el.innerHTML = logs.map((l) => `<div class="log-line ${esc(l.level)}"><span class="t">${new Date(l.t).toLocaleTimeString('en-GB', { hour12: false })}</span><span class="m">${esc(l.msg)}</span></div>`).join('');
    if (atBottom) el.scrollTop = el.scrollHeight;
  }

  // ---------- mapping table actions ----------
  $('#map-body').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('tr').dataset.id;
    const act = btn.dataset.act;
    try {
      if (act === 'edit') openEdit(id);
      else if (act === 'delete') { if (confirm('Delete mapping?')) await api('DELETE', `/api/mappings/${id}`); }
      else if (act === 'test-open') await api('POST', `/api/mappings/${id}/test`, { action: 'open' });
      else if (act === 'test-close') await api('POST', `/api/mappings/${id}/test`, { action: 'close' });
    } catch (e) { alert(e.message); }
  });
  $('#map-body').addEventListener('change', async (ev) => {
    const inp = ev.target.closest('[data-act="enable"]');
    if (!inp) return;
    const id = inp.closest('tr').dataset.id;
    try { await api('PUT', `/api/mappings/${id}`, { enabled: inp.checked }); } catch (e) { alert(e.message); }
  });

  // ---------- top bar ----------
  $('#btn-arm').addEventListener('click', () => api('POST', '/api/armed', { armed: !(S && S.armed) }).catch((e) => alert(e.message)));
  $('#btn-export').addEventListener('click', () => { const a = document.createElement('a'); a.href = '/api/showfile/export'; a.download = ''; a.click(); });
  $('#btn-import').addEventListener('click', () => $('#file-import').click());
  $('#file-import').addEventListener('change', async (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    try {
      const json = JSON.parse(await file.text());
      await api('POST', '/api/showfile/import', json);
    } catch (e) { alert('Import failed: ' + e.message); }
    ev.target.value = '';
  });
  $('#btn-log-clear').addEventListener('click', () => { logs.length = 0; renderLog(); });

  // ---------- edit dialog ----------
  const dlgEdit = $('#dlg-edit');
  const form = $('#form-edit');
  const DEFAULTS = {
    gate: { openThresholdDb: -60, hysteresisDb: 3, holdMs: 150, openLevelDb: 0, closedLevelDb: -90, fadeInMs: 40, fadeOutMs: 80, controlMute: false, invert: false },
    follow: { offsetDb: 0, minDb: -90, maxDb: 10 },
    mute: { openThresholdDb: -60, hysteresisDb: 3, holdMs: 150, invert: false },
  };

  function fillTargets() {
    const sel = form.elements.ttype;
    if (!sel.options.length) sel.innerHTML = Object.keys(TARGET_LABELS).map((k) => `<option value="${k}">${TARGET_LABELS[k]}</option>`).join('');
  }
  function fillIndex() {
    const type = form.elements.ttype.value;
    const ranges = (S && S.targetRanges) || { ch: 32, auxin: 8, bus: 16, mtx: 6, dca: 8, main_st: 0, main_m: 0, ch_send: 32 };
    const n = ranges[type];
    const idx = form.elements.tindex;
    const prev = idx.value;
    idx.innerHTML = n ? Array.from({ length: n }, (_, i) => i + 1).map((i) => {
      const key = type === 'dca' ? `/dca/${i}/fader` : `/${type === 'ch_send' ? 'ch' : type}/${pad(i)}/mix/fader`;
      const nm = S && S.names ? S.names[key] : '';
      return `<option value="${i}">${type === 'dca' ? i : pad(i)}${nm ? '  ' + esc(nm) : ''}</option>`;
    }).join('') : '<option value="">—</option>';
    idx.disabled = !n;
    if (prev && [...idx.options].some((o) => o.value === prev)) idx.value = prev;
    const send = form.elements.tsend;
    if (!send.options.length) send.innerHTML = Array.from({ length: 16 }, (_, i) => i + 1).map((i) => `<option value="${i}">${pad(i)}</option>`).join('');
    $('#fld-send').hidden = type !== 'ch_send';
  }
  function showGroups() {
    const mode = form.elements.mode.value;
    $$('fieldset.grp', form).forEach((g) => { g.hidden = g.dataset.grp !== mode; });
  }
  form.elements.ttype.addEventListener('change', fillIndex);
  form.elements.mode.addEventListener('change', showGroups);

  function setForm(m) {
    fillTargets();
    form.elements.name.value = m.name || '';
    form.elements.path.value = m.source.path || '';
    form.elements.valueMode.value = m.source.valueMode || 'auto';
    form.elements.mode.value = m.mode || 'gate';
    form.elements.ttype.value = m.target.type || 'ch';
    fillIndex();
    if (m.target.index) form.elements.tindex.value = String(m.target.index);
    if (m.target.send) form.elements.tsend.value = String(m.target.send);
    form.elements.enabled.checked = m.enabled !== false;
    for (const [k, v] of Object.entries({ ...DEFAULTS.gate, ...(m.gate || {}) })) { const el = form.elements['g_' + k]; if (el) { if (el.type === 'checkbox') el.checked = !!v; else el.value = v; } }
    for (const [k, v] of Object.entries({ ...DEFAULTS.follow, ...(m.follow || {}) })) { const el = form.elements['f_' + k]; if (el) el.value = v; }
    for (const [k, v] of Object.entries({ ...DEFAULTS.mute, ...(m.mute || {}) })) { const el = form.elements['m_' + k]; if (el) { if (el.type === 'checkbox') el.checked = !!v; else el.value = v; } }
    showGroups();
    $('#edit-err').hidden = true;
  }

  let editLabel = undefined;
  function openEdit(id) {
    editingId = id || null;
    const m = id ? S.mappings.find((x) => x.id === id) : { source: { path: '', valueMode: 'auto' }, target: { type: 'ch', index: 1 }, mode: 'gate', enabled: true };
    editLabel = m.source.label;
    $('#edit-title').textContent = id ? 'Edit Mapping' : 'New Mapping';
    setForm(m);
    dlgEdit.showModal();
  }

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const numOr = (el) => (el.value === '' ? undefined : Number(el.value));
    const type = form.elements.ttype.value;
    const target = { type };
    if (form.elements.tindex.value) target.index = Number(form.elements.tindex.value);
    if (type === 'ch_send') target.send = Number(form.elements.tsend.value);
    const payload = {
      name: form.elements.name.value,
      enabled: form.elements.enabled.checked,
      source: { path: form.elements.path.value, valueMode: form.elements.valueMode.value, label: editLabel },
      target,
      mode: form.elements.mode.value,
      gate: {
        openThresholdDb: numOr(form.elements.g_openThresholdDb), hysteresisDb: numOr(form.elements.g_hysteresisDb), holdMs: numOr(form.elements.g_holdMs),
        openLevelDb: numOr(form.elements.g_openLevelDb), closedLevelDb: numOr(form.elements.g_closedLevelDb), fadeInMs: numOr(form.elements.g_fadeInMs),
        fadeOutMs: numOr(form.elements.g_fadeOutMs), controlMute: form.elements.g_controlMute.checked, invert: form.elements.g_invert.checked,
      },
      follow: { offsetDb: numOr(form.elements.f_offsetDb), minDb: numOr(form.elements.f_minDb), maxDb: numOr(form.elements.f_maxDb) },
      mute: { openThresholdDb: numOr(form.elements.m_openThresholdDb), hysteresisDb: numOr(form.elements.m_hysteresisDb), holdMs: numOr(form.elements.m_holdMs), invert: form.elements.m_invert.checked },
    };
    try {
      if (editingId) await api('PUT', `/api/mappings/${editingId}`, payload);
      else await api('POST', '/api/mappings', payload);
      dlgEdit.close();
    } catch (e) {
      const err = $('#edit-err');
      err.textContent = e.message;
      err.hidden = false;
    }
  });
  $('#btn-add').addEventListener('click', () => openEdit(null));

  $$('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

  // ---------- tree browser ----------
  const dlgTree = $('#dlg-tree');
  const treeEl = $('#tree');

  function metaText(n) {
    if (n.type !== 'parameter') return '';
    const parts = [];
    if (n.parameterType) parts.push(n.parameterType);
    if (n.factor !== undefined) parts.push(`factor ${n.factor}`);
    if (n.minimum !== undefined || n.maximum !== undefined) parts.push(`[${n.minimum ?? '—'} … ${n.maximum ?? '—'}]`);
    if (n.access) parts.push(n.access.replace('_', '/'));
    return parts.join('  ');
  }
  function valueText(n) {
    if (n.type !== 'parameter' || n.value === undefined || n.value === null) return '';
    if (typeof n.value === 'boolean') return n.value ? 'ON' : 'OFF';
    if (n.factor && n.factor !== 1 && typeof n.scaledValue === 'number') return `${n.scaledValue}  (${n.value})`;
    return String(n.value);
  }

  function nodeHtml(n, depth) {
    const isParam = n.type === 'parameter';
    const expandable = !isParam && n.hasChildren;
    return `<div class="tbranch" data-path="${esc(n.idPath)}" data-num="${esc(n.numberPath)}">
      <div class="tnode ${isParam ? 'param' : ''}" data-kind="${esc(n.type)}">
        <span class="tw ${expandable ? '' : 'leaf'}">${expandable ? '+' : ''}</span>
        <span class="id">${esc(n.identifier || n.description || n.numberPath.split('/').pop())}</span>
        ${n.description && n.description !== n.identifier ? `<span class="desc">${esc(n.description)}</span>` : ''}
        <span class="num">#${esc(n.numberPath)}</span>
        <span class="meta">${esc(metaText(n))}</span>
        <span class="tval">${esc(valueText(n))}</span>
        ${isParam ? '<button type="button" class="small use" data-use>Use</button>' : ''}
      </div>
      <div class="tkids" hidden></div>
    </div>`;
  }

  async function loadChildren(branch, path) {
    const kids = branch ? $('.tkids', branch) : treeEl;
    try {
      const data = await api('GET', '/api/ember/tree?path=' + encodeURIComponent(path));
      kids.innerHTML = data.children.map((c) => nodeHtml(c)).join('') || '<div class="tnode"><span class="tw leaf"></span><span class="desc">empty</span></div>';
      kids.hidden = false;
      $('#tree-err').hidden = true;
    } catch (e) {
      const err = $('#tree-err');
      err.textContent = e.message;
      err.hidden = false;
    }
  }

  treeEl.addEventListener('click', async (ev) => {
    const branch = ev.target.closest('.tbranch');
    if (!branch) return;
    const use = ev.target.closest('[data-use]');
    const node = ev.target.closest('.tnode');
    if (use || (node && node.dataset.kind === 'parameter' && !ev.target.closest('.tw'))) {
      pickPath(branch.dataset.path, $('.id', branch).textContent);
      return;
    }
    const tw = $('.tw', node);
    if (!tw || tw.classList.contains('leaf')) return;
    const kids = $('.tkids', branch);
    if (!kids.hidden) { kids.hidden = true; tw.textContent = '+'; return; }
    tw.textContent = '−';
    if (!kids.dataset.loaded) { await loadChildren(branch, branch.dataset.path); kids.dataset.loaded = '1'; }
    else kids.hidden = false;
  });

  function pickPath(path, label) {
    const segs = path.split(/[/.]/).filter(Boolean);
    if (segs.length >= 2) label = `${segs[segs.length - 2]} / ${segs[segs.length - 1]}`;
    if (treePickTarget === 'edit' && dlgEdit.open) {
      form.elements.path.value = path;
      editLabel = label;
    } else {
      openEdit(null);
      form.elements.path.value = path;
      editLabel = label;
    }
    dlgTree.close();
  }

  async function openTree(target) {
    treePickTarget = target;
    $('#tree-manual').value = '';
    $('#tree-err').hidden = true;
    treeEl.innerHTML = '';
    dlgTree.showModal();
    await loadChildren(null, '');
  }
  $('#btn-browse').addEventListener('click', () => openTree('new'));
  $('#edit-browse').addEventListener('click', () => openTree('edit'));
  $('#tree-refresh').addEventListener('click', () => { treeEl.innerHTML = ''; loadChildren(null, ''); });
  $('#tree-manual-use').addEventListener('click', () => { const p = $('#tree-manual').value.trim(); if (p) pickPath(p, undefined); });
  $('#tree-manual').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#tree-manual-use').click(); } });

  // ---------- settings ----------
  const dlgSettings = $('#dlg-settings');
  const sform = $('#form-settings');
  $('#btn-settings').addEventListener('click', () => {
    if (!S) return;
    sform.elements.emberHost.value = S.connections.ember.host;
    sform.elements.emberPort.value = S.connections.ember.port;
    sform.elements.x32Host.value = S.connections.x32.host;
    sform.elements.x32Port.value = S.connections.x32.port;
    $('#settings-err').hidden = true;
    dlgSettings.showModal();
  });
  sform.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('PUT', '/api/connections', {
        ember: { host: sform.elements.emberHost.value, port: Number(sform.elements.emberPort.value) },
        x32: { host: sform.elements.x32Host.value, port: Number(sform.elements.x32Port.value) },
      });
      dlgSettings.close();
    } catch (e) { const err = $('#settings-err'); err.textContent = e.message; err.hidden = false; }
  });
  $('#btn-reconnect-ember').addEventListener('click', () => api('POST', '/api/reconnect', { which: 'ember' }).catch((e) => alert(e.message)));
  $('#btn-reconnect-x32').addEventListener('click', () => api('POST', '/api/reconnect', { which: 'x32' }).catch((e) => alert(e.message)));
  $('#btn-sync').addEventListener('click', () => api('POST', '/api/sync', {}).catch((e) => alert(e.message)));

  // ---------- simulator ----------
  const simDrawer = $('#sim-drawer');
  let simBuilt = false;
  let simDragging = null;
  function renderSim() {
    const strips = S.simulator || [];
    const body = $('#sim-body');
    if (!simBuilt || body.children.length !== strips.length) {
      body.innerHTML = strips.map((s) => `<div class="sim-strip" data-index="${s.index}">
        <span class="nm">${esc(s.name)}</span>
        <input type="range" min="-144" max="10" step="0.5" value="${s.db}" data-sim="fader" aria-label="${esc(s.name)} fader">
        <span class="db mono">${db(s.db)} dB</span>
        <button class="sim-on" data-sim="on" data-on="${s.on}">${s.on ? 'ON' : 'OFF'}</button>
      </div>`).join('');
      simBuilt = true;
      return;
    }
    for (const s of strips) {
      const row = $(`.sim-strip[data-index="${s.index}"]`, body);
      const r = $('input[type=range]', row);
      if (simDragging !== String(s.index)) r.value = s.db;
      $('.db', row).textContent = `${db(Number(r.value))} dB`;
      const on = $('.sim-on', row);
      on.dataset.on = String(s.on);
      on.textContent = s.on ? 'ON' : 'OFF';
    }
  }
  $('#btn-sim').addEventListener('click', () => {
    simDrawer.hidden = !simDrawer.hidden;
    document.body.classList.toggle('sim-open', !simDrawer.hidden);
    if (!simDrawer.hidden) renderSim();
  });
  $('#sim-close').addEventListener('click', () => { simDrawer.hidden = true; document.body.classList.remove('sim-open'); });
  let simSendTimer = null;
  $('#sim-body').addEventListener('input', (ev) => {
    const r = ev.target.closest('input[type=range]');
    if (!r) return;
    const row = r.closest('.sim-strip');
    simDragging = row.dataset.index;
    $('.db', row).textContent = `${db(Number(r.value))} dB`;
    clearTimeout(simSendTimer);
    const index = Number(row.dataset.index);
    const v = Number(r.value);
    simSendTimer = setTimeout(() => api('POST', '/api/sim/fader', { index, db: v }).catch(() => {}), 30);
  });
  $('#sim-body').addEventListener('change', (ev) => { if (ev.target.matches('input[type=range]')) setTimeout(() => { simDragging = null; }, 300); });
  $('#sim-body').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-sim="on"]');
    if (!b) return;
    const index = Number(b.closest('.sim-strip').dataset.index);
    api('POST', '/api/sim/fader', { index, on: b.dataset.on !== 'true' }).catch(() => {});
  });

  connectWs();
})();
