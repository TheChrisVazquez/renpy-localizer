# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Qué es

Traductor de juegos Ren'Py de inglés a español latinoamericano que se distribuye como **un solo archivo HTML** (`RenpyLocalizer.html`). Se ejecuta por completo en el navegador, sin servidor y sin Ren'Py. Lee los `.rpyc`/`.rpa` del juego, traduce con Google y escribe `game/tl/spanish/*.rpy` con el mismo formato e identificadores que generaría el comando `translate` de Ren'Py. Código, comentarios, mensajes de la interfaz y commits están en español.

## Comandos

```
npm run build                          # junta src/ en RenpyLocalizer.html
npm test                               # build + node --test test/*.test.js
node --test test/textproc.test.js      # un solo archivo
node --test --test-name-pattern="md5" test/*.test.js   # un solo test por nombre
```

No hay dependencias npm ni linter. `test/bundle.test.js` carga el HTML compilado: si cambias `src/`, haz el build antes de correrlo. `RenpyLocalizer.html` es un archivo generado pero se sube al repo: regenéralo y súbelo junto con los cambios en `src/`.

## Commits

- Los commits **no** llevan coautoría: nada de `Co-Authored-By:` ni líneas de atribución a Claude en el mensaje.
- Mensajes en español, cortos y descriptivos (ver `git log`).

## Build (`build.mjs`)

No usa bundler. `build.mjs` envuelve cada módulo de `src/` en un IIFE `__mod_<nombre>` y lo inserta en `src/template.html` (`/*__STYLES__*/` ← `styles.css`, `/*__SCRIPT__*/` ← código). Por eso hay restricciones:
- Los módulos van en el orden fijo del arreglo `MODULES`. Un módulo solo puede importar de los que van antes. Un módulo nuevo hay que agregarlo ahí.
- Solo se admiten `import { a, b } from './x.js';` en una línea y `export function|const|let|class …` / `export { … }`. Cualquier otra forma hace fallar el build.
- El código no puede contener la cadena `</script`.
- Todo menos `app` queda expuesto como `globalThis.RenpyLocalizer.<módulo>` (lo usan los tests).

## Arquitectura

Flujo: `app.js` (interfaz) → `pipeline.runAll` → `project.analyzeGame` → `translateProject` → `checkTranslations` → `writeOutput` → `verifyWritten`.

- **Adaptadores (independencia del entorno):** `project.js` y `pipeline.js` no tocan el navegador. Reciben
  - una carpeta con el contrato `dir.list()/dir(name)/file(name)`, `file.size/read(off,len)`. Hay versiones en `browser.js` (File System Access API o `<input webkitdirectory>`) y en `test/fs-node.js`;
  - un `writer` con `readText/writeText/remove/canRead` (`handleWriter` escribe en disco y `zipWriter` deja todo en memoria para descargar un ZIP en Firefox/Safari);
  - una `cache` (`localCache`, en localStorage) con las traducciones original→español. Permite retomar si Google corta.
- **Lectura del juego:** `pickle.js` (lector propio de pickle de Python) → `archive.js` (zlib, índices `.rpa`, `.rpyc`) → `renpy.js`. Se usa la ranura 2 del `.rpyc`, que ya trae los bloques `translate` con sus identificadores. Para `.rpyc` antiguos sin ella, `restructure` recalcula los identificadores como Ren'Py: MD5 (`md5.js`) del código canónico (`sayCode`).
- **Cadenas de interfaz:** `strings.js` replica `renpy/translation/scanstrings.py` (`_()`, `__()`, `_p()`, prioridades). `analyzeGame` también recorre `renpy/common` y descarta lo que ya existe en `tl/spanish` (en `.rpy` o `.rpyc`), así que solo se agrega lo nuevo.
- **Salida:** `renpy.js` (`dialogueBlock`, `stringsBlock`, `encodeSayString`, `quoteUnicode`) reproduce byte a byte el formato de Ren'Py. `writeOutput` **agrega** al final de los `.rpy` existentes (BOM al crear un archivo nuevo) y nunca modifica archivos originales del juego. Opcionalmente escribe `game/zz_renpy_localizer_spanish.rpy` (`FORCE_FILE`) para que el juego arranque en español.
- **Protección del texto (`textproc.js`):** `prepare` reemplaza etiquetas `{…}`, interpolaciones `[…]`, escapes `{{`/`[[` y formatos `%s` por marcadores antes de enviar el texto a Google. `finish` valida y reconstruye la respuesta. Si falla, `pipeline` traduce el texto por tramos (`segmentsOf`/`finishSegments`). `latamFix` aplica ajustes de vocabulario latinoamericano. Regla central: **una traducción debe conservar exactamente la estructura del original** (`checkTranslations`/`sameStructure`). Si no, no se escribe nada.
- **Traductor (`translator.js`):** usa el endpoint gratuito `translate.googleapis.com` o Cloud Translation v2 si hay API key. Agrupa los textos, reintenta con espera y divide el lote cuando falla.
- **Editor post-traducción:** `runAll` devuelve `final`, `project` y `prefixes`, que es lo que había en cada archivo antes de agregar. Con eso, `rewriteOutput` vuelve a generar solo los archivos que cambian cuando el usuario corrige una traducción en la interfaz.

## Otros

- `tools/rl_driver.py` no forma parte del HTML. Corre el `translate` del propio Ren'Py de un juego (con el Python del juego, compatible con Py2 y Py3) para generar la salida de referencia contra la que se comparó la del HTML.
- La interfaz usa el estilo de **shadcn/ui** (tokens HSL del tema zinc, claro/oscuro con `prefers-color-scheme`) portado a CSS puro en `src/styles.css`: no hay React ni Tailwind. Mantén esos tokens (`--primary`, `--border`, `--muted-foreground`…) y las variantes de botón (`secondary` = outline, `danger` = destructive, `small`, `primary`) al agregar interfaz.
- `README.md` está codificado en **UTF-16**. Edítalo conservando esa codificación.
