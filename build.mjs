// Junta src/ en un único archivo: RenpyLocalizer.html
// Uso: node build.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'RenpyLocalizer.html');

// Orden de dependencias.
const MODULES = ['md5', 'pickle', 'archive', 'renpy', 'strings', 'project', 'textproc', 'translator', 'pipeline', 'browser', 'app'];

const IMPORT_RE = /^import\s*\{([^}]*)\}\s*from\s*'\.\/([\w-]+)\.js';\s*$/gm;

function bundleModule(name) {
  let code = fs.readFileSync(path.join(SRC, name + '.js'), 'utf8');
  const exports = new Set();

  code = code.replace(IMPORT_RE, (_, names, from) => {
    if (!MODULES.includes(from)) throw new Error(`${name}: importa un módulo desconocido ${from}`);
    if (MODULES.indexOf(from) >= MODULES.indexOf(name)) throw new Error(`${name}: orden de módulos incorrecto (${from})`);
    const binds = names
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => s.replace(/\s+as\s+/, ': '));
    return `const { ${binds.join(', ')} } = __mod_${from};`;
  });
  if (/^import\s/m.test(code)) throw new Error(`${name}: import no soportado por build.mjs`);

  code = code.replace(/^export\s+((?:async\s+)?function\*?|const|let|class)\s+([\w$]+)/gm, (_, kind, id) => {
    exports.add(id);
    return `${kind} ${id}`;
  });
  code = code.replace(/^export\s*\{([^}]*)\};?\s*$/gm, (_, names) => {
    for (const n of names.split(',').map((s) => s.trim()).filter(Boolean)) exports.add(n);
    return '';
  });
  if (/^export\s/m.test(code)) throw new Error(`${name}: export no soportado por build.mjs`);

  return `// ---- src/${name}.js ----\nconst __mod_${name} = (() => {\n${code}\nreturn { ${[...exports].join(', ')} };\n})();\n`;
}

// La interfaz (app) va al final; antes exponemos el motor para pruebas.
const engine = MODULES.filter((m) => m !== 'app').map(bundleModule).join('\n');
const expose = `globalThis.RenpyLocalizer = { ${MODULES.filter((m) => m !== 'app').map((m) => `${m}: __mod_${m}`).join(', ')} };\n`;
const script = engine + expose + bundleModule('app');
const styles = fs.readFileSync(path.join(SRC, 'styles.css'), 'utf8');
const template = fs.readFileSync(path.join(SRC, 'template.html'), 'utf8');

if (script.includes('</script')) throw new Error('El código contiene "</script"');

const html = template.replace('/*__STYLES__*/', () => styles).replace('/*__SCRIPT__*/', () => script);
fs.writeFileSync(OUT, html, 'utf8');
console.log(`Generado ${path.relative(ROOT, OUT)} (${Math.round(html.length / 1024)} KB)`);
