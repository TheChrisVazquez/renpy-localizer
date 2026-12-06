// Ren'Py Localizer — servidor local con interfaz web.
// Uso: node server.js   (o doble clic en Iniciar.bat)

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findGames, inspectGame, pickFolder } from './lib/game.js';
import { PHASES, runJob } from './lib/job.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');
const TOKEN = crypto.randomBytes(24).toString('hex');
const START_PORT = Number(process.env.PORT) || 8765;

// ---------------------------------------------------------------------------
// Estado del trabajo en curso (uno a la vez)

let job = null;
const clients = new Set();

function snapshot() {
  if (!job) return { running: false };
  const { controller, ...rest } = job;
  return rest;
}

function broadcast() {
  const data = `data: ${JSON.stringify(snapshot())}\n\n`;
  for (const res of clients) res.write(data);
}

let pendingBroadcast = null;
function broadcastSoon() {
  if (pendingBroadcast) return;
  pendingBroadcast = setTimeout(() => {
    pendingBroadcast = null;
    broadcast();
  }, 100);
}

function startJob(game, opts) {
  const controller = new AbortController();
  job = {
    running: true,
    game: { name: game.name, basedir: game.basedir },
    phases: PHASES.map((p) => ({ ...p, state: 'pending' })),
    phase: null,
    message: '',
    done: 0,
    total: 0,
    log: [],
    warnings: [],
    result: null,
    error: null,
    startedAt: Date.now(),
    controller,
  };

  const ui = {
    phase(id, message) {
      for (const p of job.phases) {
        if (p.id === id) p.state = 'active';
        else if (p.state === 'active') p.state = 'done';
      }
      job.phase = id;
      job.message = message;
      ui.log(message);
    },
    progress(done, total) {
      job.done = done;
      job.total = total;
      broadcastSoon();
    },
    log(line) {
      job.log.push(line);
      if (job.log.length > 400) job.log.splice(0, job.log.length - 400);
      broadcastSoon();
    },
    warn(line) {
      job.warnings.push(line);
      ui.log('⚠ ' + line);
    },
  };

  runJob(game, opts, ui, controller.signal)
    .then((result) => {
      for (const p of job.phases) if (p.state === 'active') p.state = 'done';
      job.result = result;
      job.message = result.ok ? 'Traducción terminada.' : 'Terminado con advertencias.';
    })
    .catch((e) => {
      for (const p of job.phases) if (p.state === 'active') p.state = 'error';
      job.error = controller.signal.aborted ? 'Cancelado por el usuario.' : String(e?.message ?? e);
      job.message = job.error;
      job.log.push('✖ ' + job.error);
    })
    .finally(() => {
      job.running = false;
      job.finishedAt = Date.now();
      broadcast();
    });

  broadcast();
}

// ---------------------------------------------------------------------------
// HTTP

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1e6) throw new Error('petición demasiado grande');
  }
  return body ? JSON.parse(body) : {};
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, 'not found', 'text/plain');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'not found', 'text/plain');
    let body = data;
    if (rel === 'index.html') body = data.toString('utf8').replace('__RL_TOKEN__', TOKEN);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  });
}

function publicGame(g) {
  return {
    basedir: g.basedir,
    name: g.name,
    version: g.version,
    python: g.python,
    gamedir: g.gamedir,
    rpaCount: g.rpaCount,
    rpyCount: g.rpyCount,
    hasSpanish: g.hasSpanish,
    forceFile: g.forceFile,
  };
}

async function handleApi(req, res, url) {
  // Solo la página servida por nosotros conoce el token.
  const token = req.headers['x-rl-token'] ?? url.searchParams.get('token');
  if (token !== TOKEN) return send(res, 403, { error: 'token inválido' });

  if (url.pathname === '/api/events' && req.method === 'GET') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
    return;
  }

  if (req.method !== 'POST') return send(res, 405, { error: 'método no permitido' });
  const body = await readJson(req);

  if (url.pathname === '/api/pick-folder') {
    const p = await pickFolder();
    return send(res, 200, { path: p });
  }

  if (url.pathname === '/api/analyze') {
    if (!body.path || typeof body.path !== 'string') return send(res, 400, { error: 'Falta la carpeta.' });
    let games;
    try {
      games = findGames(body.path.trim().replace(/^"|"$/g, ''));
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
    return send(res, 200, { games: games.map(publicGame) });
  }

  if (url.pathname === '/api/translate') {
    if (job?.running) return send(res, 409, { error: 'Ya hay una traducción en curso.' });
    const game = typeof body.basedir === 'string' ? inspectGame(body.basedir) : null;
    if (!game) return send(res, 400, { error: 'Esa carpeta no es un juego Ren\'Py válido.' });
    if (!game.python) {
      return send(res, 400, {
        error: 'No se encontró el Python incluido en el juego (carpeta lib/). Esta versión del juego no es compatible.',
      });
    }
    if (!game.gamedir) return send(res, 400, { error: 'El juego no tiene carpeta "game".' });
    startJob(game, {
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
      forceSpanish: body.forceSpanish !== false,
    });
    return send(res, 200, { started: true });
  }

  if (url.pathname === '/api/cancel') {
    if (job?.running) job.controller.abort(new Error('Cancelado por el usuario.'));
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'no encontrado' });
}

const server = http.createServer(async (req, res) => {
  try {
    // Defensa ante DNS rebinding: solo aceptamos localhost.
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return send(res, 403, 'forbidden', 'text/plain');

    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET') return send(res, 405, 'method not allowed', 'text/plain');
    serveStatic(req, res, url.pathname);
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: String(e?.message ?? e) });
    else res.end();
  }
});

function openBrowser(url) {
  if (process.env.RL_NO_BROWSER) return;
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '""', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: process.platform === 'win32' }).unref();
  } catch {}
}

function listen(port, attempts = 20) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && attempts > 0) listen(port + 1, attempts - 1);
    else {
      console.error(e);
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}/`;
    console.log(`Ren'Py Localizer listo en ${url}`);
    console.log('Deja esta ventana abierta mientras traduces. Ctrl+C para salir.');
    openBrowser(url);
  });
}

listen(START_PORT);
