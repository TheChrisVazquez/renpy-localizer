const TOKEN = document.querySelector('meta[name="rl-token"]').content;
const $ = (id) => document.getElementById(id);

let selectedGame = null;
let lastState = null;

async function api(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rl-token': TOKEN },
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function show(el, on) {
  el.hidden = !on;
}

// ---------------------------------------------------------------------------
// 1. Carpeta del juego

function setGameError(msg) {
  $('game-error').textContent = msg || '';
  show($('game-error'), Boolean(msg));
}

function renderGame(g) {
  selectedGame = g;
  show($('game-choices'), false);
  const info = $('game-info');
  if (!g) {
    show(info, false);
    updateStart();
    return;
  }
  const problems = [];
  if (!g.python) problems.push('No se encontró el Python incluido en el juego (carpeta lib/).');
  if (!g.gamedir) problems.push('No hay carpeta game/.');

  info.innerHTML = `
    <dl>
      <dt>Juego</dt><dd><strong>${esc(g.name)}</strong></dd>
      <dt>Carpeta</dt><dd>${esc(g.basedir)}</dd>
      <dt>Ren'Py</dt><dd>${esc(g.version || 'desconocida')}</dd>
      <dt>Scripts</dt><dd>${g.rpyCount} .rpy sueltos · ${g.rpaCount} archivos .rpa</dd>
      <dt>Español</dt><dd>${g.hasSpanish ? '<span class="good">Ya existe game/tl/spanish</span> — solo se agregará lo que falte' : 'Aún no traducido'}</dd>
    </dl>
    ${problems.length ? `<div class="msg error">${esc(problems.join('\n'))}</div>` : ''}`;
  show(info, true);
  $('force').checked = Boolean(g.forceFile || !g.hasSpanish);
  updateStart();
}

async function analyze() {
  const p = $('path').value.trim();
  setGameError('');
  renderGame(null);
  if (!p) return setGameError('Escribe o elige la carpeta del juego.');
  $('analyze').disabled = true;
  try {
    const { games } = await api('/api/analyze', { path: p });
    if (!games.length) {
      setGameError('No se encontró un juego Ren\'Py en esa carpeta. Elige la carpeta que contiene el .exe del juego y las carpetas game, lib y renpy.');
    } else if (games.length === 1) {
      renderGame(games[0]);
    } else {
      const list = $('game-list');
      list.innerHTML = '';
      for (const g of games) {
        const b = document.createElement('button');
        b.type = 'button';
        b.innerHTML = `<strong>${esc(g.name)}</strong><br><span class="hint">${esc(g.basedir)}</span>`;
        b.onclick = () => {
          $('path').value = g.basedir;
          renderGame(g);
        };
        list.appendChild(b);
      }
      show($('game-choices'), true);
    }
  } catch (e) {
    setGameError(e.message);
  } finally {
    $('analyze').disabled = false;
  }
}

$('analyze').onclick = analyze;
$('path').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') analyze();
});

$('browse').onclick = async () => {
  $('browse').disabled = true;
  try {
    const { path } = await api('/api/pick-folder');
    if (path) {
      $('path').value = path;
      await analyze();
    }
  } catch (e) {
    setGameError(e.message);
  } finally {
    $('browse').disabled = false;
  }
};

// ---------------------------------------------------------------------------
// 2. Opciones

$('togglekey').onclick = () => {
  const k = $('apikey');
  k.type = k.type === 'password' ? 'text' : 'password';
  $('togglekey').textContent = k.type === 'password' ? 'Ver' : 'Ocultar';
};

// ---------------------------------------------------------------------------
// 3. Traducir

function updateStart() {
  const running = lastState?.running;
  const ok = selectedGame && selectedGame.python && selectedGame.gamedir;
  $('start').disabled = !ok || running;
  show($('cancel'), Boolean(running));
}

$('start').onclick = async () => {
  if (!selectedGame) return;
  $('start').disabled = true;
  show($('result'), false);
  try {
    await api('/api/translate', {
      basedir: selectedGame.basedir,
      apiKey: $('apikey').value,
      forceSpanish: $('force').checked,
    });
  } catch (e) {
    $('start').disabled = false;
    alert(e.message);
  }
};

$('cancel').onclick = () => api('/api/cancel').catch(() => {});

function renderState(s) {
  lastState = s;
  updateStart();
  if (!s || !s.phases) return;

  show($('progress'), true);
  $('phases').innerHTML = s.phases.map((p) => `<li class="${p.state}">${esc(p.label)}</li>`).join('');

  const pct = s.total ? Math.round((s.done / s.total) * 100) : s.running ? 0 : 100;
  $('bar-fill').style.width = pct + '%';
  $('status').textContent = s.message || '';
  $('count').textContent = s.total ? `${s.done.toLocaleString('es')} / ${s.total.toLocaleString('es')} textos` : '';

  const w = $('warnings');
  w.textContent = (s.warnings || []).map((x) => '⚠ ' + x).join('\n');
  show(w, Boolean(s.warnings?.length));

  const log = $('log');
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
  log.textContent = (s.log || []).join('\n');
  if (atBottom) log.scrollTop = log.scrollHeight;

  renderResult(s);
}

function renderResult(s) {
  const box = $('result');
  if (s.running || (!s.result && !s.error)) {
    show(box, false);
    return;
  }
  if (s.error) {
    box.innerHTML = `<div class="msg error"><strong>No se completó la traducción.</strong>\n${esc(s.error)}</div>`;
    show(box, true);
    return;
  }
  const r = s.result;
  const st = r.stats;
  const secs = Math.max(1, Math.round(((s.finishedAt || Date.now()) - s.startedAt) / 1000));
  const head = r.ok
    ? `<div class="msg ok"><strong>¡Listo!</strong> ${esc(s.game.name)} ya tiene traducción al español en <code>game/tl/spanish</code>. ${
        r.force === 'created' ? 'Abre el juego: iniciará en español.' : 'Elige "spanish" en el menú de idioma del juego (si lo tiene).'
      }</div>`
    : `<div class="msg warn"><strong>Terminado con advertencias.</strong> Revisa los avisos de arriba.</div>`;

  box.innerHTML = `
    ${head}
    <div class="stats">
      <div class="stat"><b>${st.dialogue.toLocaleString('es')}</b><span>diálogos nuevos</span></div>
      <div class="stat"><b>${st.strings.toLocaleString('es')}</b><span>textos de interfaz/menús</span></div>
      <div class="stat"><b>${(st.translated + st.fallback).toLocaleString('es')}</b><span>traducidos ahora${st.fallback ? ` (${st.fallback} por tramos)` : ''}</span></div>
      <div class="stat"><b>${st.fromCache.toLocaleString('es')}</b><span>desde la caché</span></div>
      <div class="stat"><b>${r.verify.says.toLocaleString('es')} + ${r.verify.strings.toLocaleString('es')}</b><span>verificados por Ren'Py</span></div>
      <div class="stat"><b>${secs}s</b><span>tiempo total</span></div>
    </div>
    ${r.files.length ? `<details><summary>${r.files.length} archivos escritos</summary><pre id="files">${esc(r.files.join('\n'))}</pre></details>` : ''}
    ${
      r.samples.length
        ? `<h3 style="margin-top:16px">Muestra de la traducción</h3>
           <table class="samples"><thead><tr><th>Inglés</th><th>Español</th></tr></thead><tbody>
           ${r.samples.map((x) => `<tr><td>${esc(x.en)}</td><td>${esc(x.es)}</td></tr>`).join('')}
           </tbody></table>`
        : ''
    }`;
  show(box, true);
}

function connect() {
  const es = new EventSource('/api/events?token=' + encodeURIComponent(TOKEN));
  es.onmessage = (ev) => renderState(JSON.parse(ev.data));
  es.onerror = () => {
    es.close();
    setTimeout(connect, 2000);
  };
}

connect();
