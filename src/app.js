// Interfaz del HTML.

import { fileListDir, handleDir, handleWriter, localCache, makeZip, zipWriter } from './browser.js';
import { blockOf } from './renpy.js';
import { analyzeGame, findGameRoots, FORCE_FILE } from './project.js';
import { rewriteOutput, runAll, sameStructure } from './pipeline.js';

const $ = (id) => document.getElementById(id);
const show = (el, on) => (el.hidden = !on);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (n) => Number(n).toLocaleString('es');

const canWrite = typeof window.showDirectoryPicker === 'function';
const cache = localCache();

const PHASES = [
  ['analyze', 'Analizar el juego'],
  ['translate', 'Traducir con Google'],
  ['write', 'Escribir game/tl/spanish'],
  ['verify', 'Verificar lo escrito'],
];

let current = null; // { root, project, mode: 'write' | 'zip' }
let running = null; // AbortController

if (!canWrite) {
  const n = $('browser-note');
  n.innerHTML =
    '<strong>Este navegador no permite guardar directamente en carpetas.</strong> Funciona igual, pero al final descargarás un ZIP ' +
    'que debes descomprimir dentro de la carpeta del juego. Para guardar directo, abre este archivo en <strong>Chrome</strong> o <strong>Edge</strong>.';
  show(n, true);
}

// ---------------------------------------------------------------------------
// 1. Elegir carpeta

function setError(msg) {
  $('game-error').textContent = msg || '';
  show($('game-error'), Boolean(msg));
}

$('pick').onclick = async () => {
  setError('');
  if (!canWrite) {
    $('pick-fallback').click();
    return;
  }
  let handle;
  try {
    handle = await window.showDirectoryPicker({ id: 'renpy-game', mode: 'readwrite' });
  } catch (e) {
    if (e?.name !== 'AbortError') setError('No se pudo abrir la carpeta: ' + e.message);
    return;
  }
  await openRoot(handleDir(handle), 'write');
};

$('pick-fallback').onchange = async (ev) => {
  const files = ev.target.files;
  if (!files?.length) return;
  await openRoot(fileListDir(files), 'zip');
  ev.target.value = '';
};

async function openRoot(dir, mode) {
  current = null;
  show($('game-info'), false);
  show($('game-choices'), false);
  updateButtons();
  $('pick').disabled = true;
  try {
    const roots = await findGameRoots(dir);
    if (!roots.length) {
      setError("No se encontró un juego Ren'Py en esa carpeta. Elige la carpeta que contiene el .exe del juego y las carpetas game, lib y renpy.");
    } else if (roots.length === 1) {
      await selectGame(roots[0], mode);
    } else {
      const list = $('game-list');
      list.innerHTML = '';
      for (const r of roots) {
        const b = document.createElement('button');
        b.type = 'button';
        b.innerHTML = `<strong>${esc(r.base?.name ?? r.path)}</strong><br><span class="hint">${esc(dir.name + '/' + r.path)}</span>`;
        b.onclick = () => selectGame(r, mode);
        list.appendChild(b);
      }
      show($('game-choices'), true);
    }
  } catch (e) {
    setError(e.message);
  } finally {
    $('pick').disabled = false;
  }
}

async function selectGame(root, mode) {
  show($('game-choices'), false);
  const info = $('game-info');
  info.innerHTML = '<p class="hint">Analizando el juego…</p>';
  show(info, true);
  try {
    const project = await analyzeGame(root);
    current = { root, project, mode };
    const dlg = project.dialogue.reduce((n, d) => n + blockOf(d.t).filter((x) => typeof x.what === 'string').length, 0);
    const missingFonts = project.fonts.filter((f) => f.missing);
    info.innerHTML = `
      <dl>
        <dt>Juego</dt><dd><strong>${esc(root.base?.name ?? 'game')}</strong></dd>
        <dt>Scripts</dt><dd>${fmt(project.stats.scripts)} compilados</dd>
        <dt>Por traducir</dt><dd><strong>${fmt(dlg)}</strong> líneas de diálogo y <strong>${fmt(project.strings.length)}</strong> textos de interfaz/menús</dd>
        <dt>Español</dt><dd>${
          project.hasSpanish ? '<span class="good">Ya existe game/tl/spanish</span> — solo se agregará lo que falte' : 'Aún no traducido'
        }</dd>
      </dl>
      ${project.warnings.length ? `<div class="msg warn">${esc(project.warnings.map((w) => '⚠ ' + w).join('\n'))}</div>` : ''}
      ${
        missingFonts.length
          ? `<div class="msg warn">${esc(missingFonts.map((f) => `⚠ La fuente ${f.font} no tiene: ${f.missing}`).join('\n'))}</div>`
          : ''
      }
      ${!dlg && !project.strings.length ? '<div class="msg ok">Este juego ya está completamente traducido. Puedes volver a ejecutar para cambiar la opción de inicio en español.</div>' : ''}`;
    $('force').checked = project.forceFile || !project.hasSpanish;
  } catch (e) {
    current = null;
    info.innerHTML = `<div class="msg error">No se pudo analizar el juego: ${esc(e.message)}</div>`;
  }
  updateButtons();
}

// ---------------------------------------------------------------------------
// 2. Opciones

$('togglekey').onclick = () => {
  const k = $('apikey');
  k.type = k.type === 'password' ? 'text' : 'password';
  $('togglekey').textContent = k.type === 'password' ? 'Ver' : 'Ocultar';
};

$('clear-cache').onclick = () => {
  cache.clear();
  alert('Caché de traducciones borrada.');
};

// ---------------------------------------------------------------------------
// 3. Traducir

function updateButtons() {
  $('start').disabled = !current || Boolean(running);
  $('pick').disabled = Boolean(running);
  show($('cancel'), Boolean(running));
}

const state = { phases: [], log: [], warnings: [], done: 0, total: 0, message: '' };

function render() {
  show($('progress'), true);
  $('phases').innerHTML = state.phases.map((p) => `<li class="${p.state}">${esc(p.label)}</li>`).join('');
  const pct = state.total ? Math.round((state.done / state.total) * 100) : 0;
  $('bar-fill').style.width = pct + '%';
  $('status').textContent = state.message;
  $('count').textContent = state.total ? `${fmt(state.done)} / ${fmt(state.total)} textos` : '';
  $('warnings').textContent = state.warnings.map((w) => '⚠ ' + w).join('\n');
  show($('warnings'), state.warnings.length > 0);
  const log = $('log');
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
  log.textContent = state.log.join('\n');
  if (atBottom) log.scrollTop = log.scrollHeight;
}

let renderQueued = false;
const renderSoon = () => {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
};

const ui = {
  phase(id, message) {
    for (const p of state.phases) {
      if (p.id === id) p.state = 'active';
      else if (p.state === 'active') p.state = 'done';
    }
    state.message = message;
    ui.log(message);
  },
  progress(done, total) {
    state.done = done;
    state.total = total;
    renderSoon();
  },
  log(m) {
    state.log.push(m);
    if (state.log.length > 500) state.log.splice(0, state.log.length - 500);
    renderSoon();
  },
  warn(m) {
    state.warnings.push(m);
    ui.log('⚠ ' + m);
  },
};

$('cancel').onclick = () => running?.abort(new Error('Cancelado por el usuario.'));

$('start').onclick = async () => {
  if (!current || running) return;
  const { root, mode } = current;
  running = new AbortController();
  updateButtons();
  show($('result'), false);
  Object.assign(state, {
    phases: PHASES.map(([id, label]) => ({ id, label, state: 'pending' })),
    log: [],
    warnings: [],
    done: 0,
    total: 0,
    message: '',
  });
  render();
  const started = Date.now();

  try {
    const gameDir = root.gameDir ?? (await root.base.dir('game'));
    let writer;
    if (mode === 'write') {
      // Pedimos permiso de escritura si hiciera falta.
      const h = gameDir.handle;
      if ((await h.queryPermission?.({ mode: 'readwrite' })) !== 'granted') {
        if ((await h.requestPermission?.({ mode: 'readwrite' })) !== 'granted') throw new Error('Sin permiso para guardar en la carpeta del juego.');
      }
      writer = handleWriter(h);
    } else {
      writer = zipWriter(gameDir);
    }

    const result = await runAll(root, {
      apiKey: $('apikey').value,
      forceSpanish: $('force').checked,
      cache,
      writer,
      signal: running.signal,
      ui,
      project: current.project,
    });

    for (const p of state.phases) if (p.state !== 'error') p.state = 'done';
    state.message = result.ok ? 'Traducción terminada.' : 'Terminado con advertencias.';
    render();

    let zipUrl = null;
    if (mode === 'zip') {
      const files = [...writer.files].map(([rel, text]) => ({ name: 'game/' + rel, text }));
      if (files.length) zipUrl = URL.createObjectURL(makeZip(files));
    }
    renderResult(result, Date.now() - started, zipUrl, mode, writer);

    // El análisis queda viejo tras escribir.
    current = null;
    show($('game-info'), false);
  } catch (e) {
    for (const p of state.phases) if (p.state === 'active') p.state = 'error';
    state.message = running.signal.aborted ? 'Cancelado.' : 'No se completó la traducción.';
    render();
    $('result').innerHTML = `<div class="msg error"><strong>${esc(state.message)}</strong>\n${esc(running.signal.aborted ? '' : e.message)}\n\nNo se escribió ningún archivo a medias. Lo ya traducido quedó en la caché: al reintentar, continúa donde quedó.</div>`;
    show($('result'), true);
  } finally {
    running = null;
    updateButtons();
  }
};

function renderResult(r, ms, zipUrl, mode, writer) {
  const st = r.stats;
  const secs = Math.max(1, Math.round(ms / 1000));
  let head;
  if (mode === 'zip') {
    head = zipUrl
      ? `<div class="msg ok"><strong>¡Listo!</strong> Descarga el ZIP y descomprímelo dentro de la carpeta principal del juego (donde está el .exe). Debe quedar <code>game/tl/spanish/</code>.
         <div class="row" style="margin-top:10px"><a id="zip-link" class="button" href="${zipUrl}" download="traduccion-espanol.zip">Descargar ZIP</a></div>
         ${writer.removed.has(FORCE_FILE) ? `<p class="hint">Para quitar el arranque en español, borra a mano <code>game/${FORCE_FILE}</code> y su <code>.rpyc</code>.</p>` : ''}</div>`
      : '<div class="msg ok">No había nada nuevo que escribir.</div>';
  } else {
    head = r.ok
      ? `<div class="msg ok"><strong>¡Listo!</strong> El juego ya tiene traducción al español en <code>game/tl/spanish</code>. ${
          r.force === 'created' ? 'Ábrelo: iniciará en español.' : 'Elige "spanish" en el menú de idioma del juego (si lo tiene).'
        }</div>`
      : '<div class="msg warn"><strong>Terminado con advertencias.</strong> Revisa los avisos de arriba.</div>';
  }

  $('result').innerHTML = `
    ${head}
    <div class="stats">
      <div class="stat"><b>${fmt(st.dialogue)}</b><span>líneas de diálogo</span></div>
      <div class="stat"><b>${fmt(st.strings)}</b><span>textos de interfaz/menús</span></div>
      <div class="stat"><b>${fmt(st.translated + st.fallback)}</b><span>traducidos ahora${st.fallback ? ` (${fmt(st.fallback)} por tramos)` : ''}</span></div>
      <div class="stat"><b>${fmt(st.fromCache)}</b><span>desde la caché</span></div>
      <div class="stat"><b>${secs} s</b><span>tiempo total</span></div>
    </div>
    ${r.written.length ? `<details><summary>${r.written.length} archivos escritos</summary><pre>${esc(r.written.map((w) => 'game/' + w).join('\n'))}</pre></details>` : ''}
    <div id="editor"></div>`;
  show($('result'), true);
  setupEditor(r, writer, mode);
}

// ---------------------------------------------------------------------------
// 4. Revisar y corregir traducciones

const PAGE = 50;
let editor = null;

function setupEditor(r, writer, mode) {
  const items = r.order.filter((en) => r.final.has(en)).map((en, i) => ({ n: i + 1, en, edited: false }));
  editor = { r, writer, mode, items, page: 0, query: '', onlyEdited: false, queue: Promise.resolve() };
  if (!items.length) return;
  $('editor').innerHTML = `
    <h3>Revisar traducciones</h3>
    <p class="hint">Corrige cualquier traducción. Se guarda al presionar <kbd>Enter</kbd>, al salir del campo o con <strong>Guardar</strong>
      (<kbd>Shift</kbd>+<kbd>Enter</kbd> agrega un salto de línea, <kbd>Esc</kbd> deshace). Las etiquetas como <code>{b}</code> y las variables como <code>[nombre]</code> deben quedar igual.
      Un mismo texto en inglés se corrige en todos los lugares donde aparece.</p>
    <div class="row editor-bar">
      <input id="ed-search" type="text" placeholder="Buscar en inglés o español…" autocomplete="off" spellcheck="false">
      <label class="check inline"><input id="ed-edited" type="checkbox"><span>Solo editadas</span></label>
    </div>
    <div id="ed-status" class="hint"></div>
    <div id="ed-list" class="ed-list"></div>
    <div id="ed-pager" class="row between"></div>
    <div class="ed-finish">
      <button id="ed-finish" class="primary" type="button">Finalizar</button>
    </div>`;
  $('ed-finish').onclick = finishEditor;
  let t;
  $('ed-search').oninput = () => {
    clearTimeout(t);
    t = setTimeout(() => {
      editor.query = $('ed-search').value.trim().toLowerCase();
      editor.page = 0;
      renderEditor();
    }, 200);
  };
  $('ed-edited').onchange = () => {
    editor.onlyEdited = $('ed-edited').checked;
    editor.page = 0;
    renderEditor();
  };
  renderEditor();
}

function filtered() {
  const { items, query, onlyEdited, r } = editor;
  return items.filter(
    (it) =>
      (!onlyEdited || it.edited) &&
      (!query || it.en.toLowerCase().includes(query) || r.final.get(it.en).toLowerCase().includes(query)),
  );
}

function renderEditor() {
  const list = filtered();
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  editor.page = Math.min(editor.page, pages - 1);
  const slice = list.slice(editor.page * PAGE, (editor.page + 1) * PAGE);
  const edited = editor.items.filter((it) => it.edited).length;
  $('ed-status').textContent =
    `${fmt(list.length)} de ${fmt(editor.items.length)} textos` + (edited ? ` · ${fmt(edited)} corregidos` : '');

  const box = $('ed-list');
  box.innerHTML = '';
  for (const it of slice) {
    const row = document.createElement('div');
    row.className = 'ed-row' + (it.edited ? ' edited' : '');
    row.innerHTML = `
      <div class="ed-en"><span class="ed-n">#${it.n}</span>${esc(it.en)}</div>
      <div class="ed-es">
        <textarea rows="1" spellcheck="true" lang="es"></textarea>
        <div class="row ed-actions">
          <span class="ed-msg"></span>
          <button type="button" class="small" hidden>Guardar</button>
        </div>
      </div>`;
    const ta = row.querySelector('textarea');
    const btn = row.querySelector('button');
    const msg = row.querySelector('.ed-msg');
    ta.value = editor.r.final.get(it.en);
    const grow = () => {
      ta.style.height = 'auto';
      ta.style.height = ta.scrollHeight + 2 + 'px';
    };
    const dirty = () => ta.value !== editor.r.final.get(it.en);
    const setMsg = (text, cls = '') => {
      msg.textContent = text;
      msg.className = 'ed-msg ' + cls;
    };
    const commit = () => {
      if (!dirty()) return;
      const value = ta.value;
      if (!value.trim()) return setMsg('La traducción no puede quedar vacía.', 'bad');
      if (!sameStructure(it.en, value)) return setMsg('Faltan o sobran etiquetas {…} o variables […] del original. No se guardó.', 'bad');
      setMsg('Guardando…');
      btn.hidden = true;
      saveEdit(it, value).then(
        () => {
          row.classList.add('edited');
          if (!dirty()) setMsg('Guardado ✓', 'good');
        },
        (e) => {
          setMsg('No se pudo guardar: ' + e.message, 'bad');
          btn.hidden = !dirty();
        },
      );
    };
    ta.oninput = () => {
      grow();
      btn.hidden = !dirty();
      setMsg(dirty() ? 'Sin guardar' : '');
    };
    ta.onkeydown = (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        commit();
      } else if (ev.key === 'Escape') {
        ta.value = editor.r.final.get(it.en);
        ta.oninput();
      }
    };
    ta.onblur = commit;
    btn.onmousedown = (ev) => ev.preventDefault(); // que el clic no dispare antes el blur
    btn.onclick = commit;
    box.appendChild(row);
    requestAnimationFrame(grow);
  }

  const pager = $('ed-pager');
  pager.innerHTML = '';
  if (pages > 1) {
    const mk = (label, to, disabled) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'secondary small';
      b.textContent = label;
      b.disabled = disabled;
      b.onclick = () => {
        editor.page = to;
        renderEditor();
        $('editor').scrollIntoView({ block: 'start' });
      };
      return b;
    };
    pager.append(
      mk('← Anterior', editor.page - 1, editor.page === 0),
      Object.assign(document.createElement('span'), { className: 'hint', textContent: `Página ${editor.page + 1} de ${pages}` }),
      mk('Siguiente →', editor.page + 1, editor.page >= pages - 1),
    );
  }
}

/** Guarda una corrección: caché + archivos tl (en orden, una a la vez). */
function saveEdit(it, value) {
  const ed = editor;
  const job = ed.queue.then(async () => {
    const old = ed.r.final.get(it.en);
    ed.r.final.set(it.en, value);
    try {
      await rewriteOutput(ed.r.project, ed.r.final, ed.writer, ed.r.prefixes);
    } catch (e) {
      ed.r.final.set(it.en, old);
      throw e;
    }
    cache.set(it.en, value);
    await cache.save();
    it.edited = true;
    if (ed.mode === 'zip') refreshZip(ed.writer);
    if (editor === ed) {
      const n = ed.items.filter((x) => x.edited).length;
      const st = $('ed-status');
      st.textContent = st.textContent.replace(/ · .*$/, '') + ` · ${fmt(n)} corregidos`;
    }
  });
  ed.queue = job.catch(() => {});
  return job;
}

/** Guarda lo pendiente y cierra la revisión. */
async function finishEditor() {
  const ed = editor;
  const btn = $('ed-finish');
  btn.disabled = true;
  // Lo que se esté editando se guarda al perder el foco.
  document.activeElement?.blur?.();
  await ed.queue;
  const bad = [...$('ed-list').querySelectorAll('.ed-msg.bad')].length;
  if (bad && !confirm(`${bad} corrección(es) no se pudieron guardar (etiquetas o variables distintas, o vacías). ¿Finalizar de todos modos y descartarlas?`)) {
    btn.disabled = false;
    return;
  }
  const n = ed.items.filter((x) => x.edited).length;
  const where = ed.mode === 'zip' ? 'el ZIP (descárgalo de nuevo si ya lo habías bajado)' : '<code>game/tl/spanish</code>';
  editor = null;
  $('editor').innerHTML = `<div class="msg ok"><strong>Revisión terminada.</strong> ${
    n ? `${fmt(n)} corrección${n === 1 ? '' : 'es'} guardada${n === 1 ? '' : 's'} en ${where}.` : 'No se hicieron correcciones.'
  } Ya puedes abrir el juego o elegir otra carpeta.</div>`;
  $('result').scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function refreshZip(writer) {
  const a = $('zip-link');
  if (!a) return;
  const files = [...writer.files].map(([rel, text]) => ({ name: 'game/' + rel, text }));
  URL.revokeObjectURL(a.href);
  a.href = URL.createObjectURL(makeZip(files));
}
