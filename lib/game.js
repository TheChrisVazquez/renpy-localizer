// Detección de juegos Ren'Py y ejecución del driver de Python del propio juego.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DRIVER = path.join(HERE, '..', 'python', 'rl_driver.py');

const exists = (p) => fs.existsSync(p);
const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function listDir(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Busca el script lanzador (Juego.py) que arranca Ren'Py. */
function findLauncher(dir) {
  const pys = listDir(dir)
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.py'))
    .map((e) => path.join(dir, e.name))
    .filter((p) => {
      try {
        return /renpy\.bootstrap|import renpy/.test(fs.readFileSync(p, 'utf8'));
      } catch {
        return false;
      }
    });
  if (pys.length <= 1) return pys[0] ?? null;

  // Si hay varios, preferimos el que tenga un .exe/.sh con el mismo nombre.
  const names = new Set(listDir(dir).map((e) => e.name.toLowerCase()));
  const match = pys.find((p) => {
    const base = path.basename(p, '.py').toLowerCase();
    return names.has(base + '.exe') || names.has(base + '.sh');
  });
  return match ?? pys[0];
}

/** Busca el python que trae el juego. */
function findPython(dir) {
  const lib = path.join(dir, 'lib');
  const win = process.platform === 'win32';
  const exe = win ? 'python.exe' : 'python';

  const preferred = win
    ? ['py3-windows-x86_64', 'py2-windows-x86_64', 'windows-x86_64', 'py3-windows-i686', 'windows-i686']
    : process.platform === 'darwin'
      ? ['py3-mac-universal', 'py3-mac-x86_64', 'mac-x86_64', 'darwin-x86_64', 'py2-mac-x86_64']
      : ['py3-linux-x86_64', 'py2-linux-x86_64', 'linux-x86_64', 'py3-linux-aarch64', 'linux-i686'];

  for (const sub of preferred) {
    const p = path.join(lib, sub, exe);
    if (exists(p)) return p;
  }
  for (const e of listDir(lib)) {
    if (!e.isDirectory()) continue;
    if (win && !/windows/i.test(e.name)) continue;
    const p = path.join(lib, e.name, exe);
    if (exists(p)) return p;
  }
  return null;
}

function readVersion(dir) {
  try {
    const src = fs.readFileSync(path.join(dir, 'renpy', 'vc_version.py'), 'utf8');
    const m = src.match(/^version\s*=\s*['"]([^'"]+)['"]/m);
    if (m) return m[1];
  } catch {}
  return null;
}

/** ¿Es `dir` la raíz de un juego Ren'Py? Devuelve info o null. */
export function inspectGame(dir) {
  if (!isDir(path.join(dir, 'renpy'))) return null;
  const launcher = findLauncher(dir);
  if (!launcher) return null;

  const gamedir = path.join(dir, 'game');
  const python = findPython(dir);
  const tlDir = path.join(gamedir, 'tl', 'spanish');

  let rpa = 0;
  let rpy = 0;
  const walk = (d, depth) => {
    for (const e of listDir(d)) {
      if (e.isDirectory()) {
        if (depth < 4 && e.name !== 'tl' && e.name !== 'cache' && e.name !== 'saves') walk(path.join(d, e.name), depth + 1);
      } else if (e.name.endsWith('.rpa')) rpa++;
      else if (e.name.endsWith('.rpy')) rpy++;
    }
  };
  if (isDir(gamedir)) walk(gamedir, 0);

  return {
    basedir: dir,
    name: path.basename(launcher, '.py'),
    launcher,
    python,
    gamedir: isDir(gamedir) ? gamedir : null,
    version: readVersion(dir),
    rpaCount: rpa,
    rpyCount: rpy,
    hasSpanish: isDir(tlDir),
    forceFile: exists(path.join(gamedir, FORCE_FILE)),
  };
}

/** Busca juegos en la carpeta elegida (también arriba y hasta 2 niveles abajo). */
export function findGames(selected) {
  const dir = path.resolve(selected);
  if (!isDir(dir)) throw new Error('La carpeta no existe: ' + dir);

  const found = new Map();
  const tryDir = (d) => {
    if (found.has(d)) return;
    const g = inspectGame(d);
    if (g) found.set(d, g);
  };

  tryDir(dir);
  // Si eligieron la carpeta "game" (o una de dentro), subimos.
  let up = dir;
  for (let i = 0; i < 3 && !found.size; i++) {
    up = path.dirname(up);
    tryDir(up);
  }
  if (!found.size) {
    for (const e of listDir(dir)) {
      if (!e.isDirectory()) continue;
      const d1 = path.join(dir, e.name);
      tryDir(d1);
      for (const e2 of listDir(d1)) {
        if (e2.isDirectory()) tryDir(path.join(d1, e2.name));
      }
    }
  }
  return [...found.values()];
}

// ---------------------------------------------------------------------------

export const FORCE_FILE = 'zz_renpy_localizer_spanish.rpy';
const FORCE_MARK = '# Generado por Ren\'Py Localizer';

/** Crea o quita el archivo que hace que el juego arranque en español. */
export async function setForceSpanish(game, enabled) {
  const file = path.join(game.gamedir, FORCE_FILE);
  if (enabled) {
    const body =
      '﻿' +
      FORCE_MARK +
      '\n' +
      '# Hace que el juego inicie en español (game/tl/spanish).\n' +
      '# Borra este archivo (y su .rpyc) para volver al idioma original.\n' +
      '\n' +
      'init 1500 python:\n' +
      '    config.language = "spanish"\n';
    await fsp.writeFile(file, body, 'utf8');
    return 'created';
  }
  if (exists(file)) {
    const txt = await fsp.readFile(file, 'utf8');
    if (!txt.includes(FORCE_MARK)) return 'foreign';
    await fsp.rm(file, { force: true });
    await fsp.rm(file + 'c', { force: true });
    return 'removed';
  }
  return 'absent';
}

// ---------------------------------------------------------------------------

/**
 * Archivos que Ren'Py crea al arrancar y que no existían antes del trabajo.
 * Se borran al final para dejar el juego como estaba (salvo tl/spanish).
 */
export function snapshotArtifacts(game) {
  const list = [
    path.join(game.basedir, 'log.txt'),
    path.join(game.basedir, 'traceback.txt'),
    path.join(game.basedir, 'errors.txt'),
    path.join(game.basedir, '__pycache__'),
    path.join(game.gamedir, 'saves'),
  ];
  return list.filter((p) => !exists(p));
}

export async function cleanupArtifacts(paths) {
  for (const p of paths) {
    try {
      await fsp.rm(p, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Ejecuta el driver en un modo (collect | apply | verify).
 */
export async function runDriver(game, mode, { input, signal, onLog, timeoutMs = 20 * 60 * 1000 } = {}) {
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'renpy-localizer-'));
  const out = path.join(work, 'out.json');
  const inp = path.join(work, 'in.json');
  const saves = path.join(work, 'saves');

  try {
    if (input) await fsp.writeFile(inp, JSON.stringify(input), 'utf8');

    const env = { ...process.env };
    delete env.PYTHONHOME;
    delete env.PYTHONPATH;
    delete env.PYTHONSTARTUP;
    delete env.RENPY_LANGUAGE;
    Object.assign(env, {
      RL_MODE: mode,
      RL_LANG: 'spanish',
      RL_OUT: out,
      RL_LAUNCHER: game.launcher,
      RENPY_PATH_TO_SAVES: saves,
      PYTHONIOENCODING: 'utf-8',
    });
    if (input) env.RL_IN = inp;

    const tail = [];
    const code = await new Promise((resolve, reject) => {
      const child = spawn(game.python, [DRIVER], {
        cwd: game.basedir,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const onData = (buf) => {
        for (const line of buf.toString('utf8').split(/\r?\n/)) {
          if (!line.trim()) continue;
          tail.push(line);
          if (tail.length > 60) tail.shift();
          onLog?.(line);
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);

      const kill = () => child.kill();
      const timer = setTimeout(() => {
        tail.push('Tiempo de espera agotado.');
        kill();
      }, timeoutMs);
      signal?.addEventListener('abort', kill, { once: true });

      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error('No se pudo ejecutar el Python del juego: ' + e.message));
      });
      child.on('close', (c) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', kill);
        resolve(c);
      });
    });

    if (signal?.aborted) throw signal.reason ?? new Error('cancelado');

    let res = null;
    try {
      res = JSON.parse(await fsp.readFile(out, 'utf8'));
    } catch {}

    if (!res) {
      let tb = '';
      try {
        tb = await fsp.readFile(path.join(game.basedir, 'traceback.txt'), 'utf8');
      } catch {}
      throw new Error(
        `Ren'Py no devolvió resultado (código ${code}).\n` + (tb || tail.join('\n')),
      );
    }
    if (!res.ok) throw new Error('Error dentro de Ren\'Py:\n' + res.error);
    return res;
  } finally {
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------

/** Abre el selector de carpetas nativo del sistema. */
export function pickFolder() {
  return new Promise((resolve, reject) => {
    let cmd;
    let args;

    if (process.platform === 'win32') {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        '$owner = New-Object System.Windows.Forms.Form -Property @{TopMost = $true; ShowInTaskbar = $false}',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
        "$d.Description = 'Selecciona la carpeta del juego Ren''Py'",
        '$d.ShowNewFolderButton = $false',
        "if ($d.ShowDialog($owner) -eq 'OK') { Write-Output $d.SelectedPath }",
      ].join('; ');
      cmd = 'powershell.exe';
      args = ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')];
    } else if (process.platform === 'darwin') {
      cmd = 'osascript';
      args = ['-e', 'POSIX path of (choose folder with prompt "Selecciona la carpeta del juego Ren\'Py")'];
    } else {
      cmd = 'zenity';
      args = ['--file-selection', '--directory', '--title=Selecciona la carpeta del juego'];
    }

    const child = spawn(cmd, args, { windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (b) => (out += b.toString('utf8')));
    child.on('error', (e) => reject(new Error('No se pudo abrir el selector de carpetas: ' + e.message)));
    child.on('close', () => {
      const p = out.trim().split(/\r?\n/).pop()?.trim();
      resolve(p || null);
    });
  });
}
