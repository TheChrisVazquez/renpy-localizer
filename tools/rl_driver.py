# -*- coding: utf-8 -*-
"""
Ren'Py Localizer - driver.

Se ejecuta con el Python que trae el propio juego (lib/py3-*/python.exe o
lib/*/python.exe) y arranca Ren'Py con el comando oficial `translate`, pero
enganchando su "filtro" de texto. Así los archivos tl/<idioma>/*.rpy los
genera Ren'Py mismo (identificadores, comillas y formato exactos) y nosotros
solo decidimos qué texto va dentro.

Modos (variable de entorno RL_MODE):
    collect  -> no escribe nada; devuelve los textos pendientes de traducir.
    apply    -> escribe tl/<idioma>/ usando las traducciones de RL_IN.
    verify   -> comprueba lo ya escrito (etiquetas, corchetes, pendientes).

Compatible con Python 2.7 (Ren'Py 7) y Python 3 (Ren'Py 8).
"""

from __future__ import print_function

import io
import json
import os
import struct
import sys
import traceback
import types

MODE = os.environ.get("RL_MODE", "collect")
LANG = os.environ.get("RL_LANG", "spanish")
OUT = os.environ["RL_OUT"]
INP = os.environ.get("RL_IN")
LAUNCHER = os.path.abspath(os.environ["RL_LAUNCHER"])
BASEDIR = os.path.dirname(LAUNCHER)

# Caracteres que una fuente necesita para mostrar español.
SPANISH_CHARS = u"áéíóúñÁÉÍÓÚÑüÜ¿¡"

try:
    text_type = unicode  # noqa: F821 (Python 2)
except NameError:
    text_type = str

sys.dont_write_bytecode = True

# Ren'Py lee sus argumentos de sys.argv: <basedir> translate <idioma>
sys.argv = [LAUNCHER, BASEDIR, "translate", LANG]

_result_written = [False]


def write_result(obj):
    data = json.dumps(obj, ensure_ascii=True)
    if not isinstance(data, bytes):
        data = data.encode("ascii")
    with open(OUT, "wb") as f:
        f.write(data)
    _result_written[0] = True


def to_text(s):
    if isinstance(s, bytes):
        return s.decode("utf-8", "replace")
    return text_type(s)


def load_launcher():
    name = "rl_game_launcher"
    try:
        import importlib.util as iu
    except ImportError:
        iu = None

    if iu is not None and hasattr(iu, "spec_from_file_location"):
        spec = iu.spec_from_file_location(name, LAUNCHER)
        mod = iu.module_from_spec(spec)
        sys.modules[name] = mod
        spec.loader.exec_module(mod)
        return mod

    import imp
    return imp.load_source(name, LAUNCHER)


# ---------------------------------------------------------------------------
# Fuentes (.rpy) que solo existen dentro de los archivos .rpa
# ---------------------------------------------------------------------------

REDIRECT = {}        # ruta normalizada en gamedir -> contenido unicode ("" si no hay fuente)
REDIRECT_ORDER = []
NO_SOURCE = []       # scripts sin .rpy (solo .rpyc): se traduce el diálogo, no las cadenas _()


def loader_read(renpy, name):
    try:
        f = renpy.loader.load(name, tl=False)
    except TypeError:
        f = renpy.loader.load(name)
    try:
        return f.read()
    finally:
        try:
            f.close()
        except Exception:
            pass


def loader_loadable(renpy, name):
    try:
        return renpy.loader.loadable(name, tl=False)
    except TypeError:
        return renpy.loader.loadable(name)


def decode_source(data):
    try:
        return data.decode("utf-8", "python_strict")
    except Exception:
        return data.decode("utf-8", "replace")


def prepare_sources(renpy):
    gamedir = os.path.normpath(renpy.config.gamedir)
    seen = set()

    for d, fn in renpy.loader.listdirfiles():
        fn = fn.replace("\\", "/")

        if fn.startswith("tl/") or fn.startswith("saves/") or fn.startswith("cache/"):
            continue

        if d is not None and os.path.normpath(d) != gamedir:
            continue

        if fn.endswith(".rpyc"):
            base, src = fn[:-5], ".rpy"
        elif fn.endswith(".rpymc"):
            base, src = fn[:-6], ".rpym"
        else:
            continue

        full = os.path.normpath(os.path.join(gamedir, base + src))
        if full in seen:
            continue
        seen.add(full)

        # Si la fuente está en disco, Ren'Py la maneja por su cuenta.
        if os.path.exists(full):
            continue
        if os.path.exists(os.path.join(gamedir, base + "_ren.py")):
            continue

        data = u""
        if loader_loadable(renpy, base + src):
            data = decode_source(loader_read(renpy, base + src))
        else:
            NO_SOURCE.append(base + src)

        REDIRECT[full] = data
        REDIRECT_ORDER.append(full)


def install_source_patches(renpy):
    g = renpy.translation.generation
    ss = renpy.translation.scanstrings

    orig_tlf = g.translate_list_files

    def translate_list_files():
        rv = list(orig_tlf())
        have = set(os.path.normpath(i) for i in rv)
        for i in REDIRECT_ORDER:
            if i not in have:
                rv.append(i)
        return rv

    g.translate_list_files = translate_list_files

    orig_lll = renpy.lexer.list_logical_lines

    def list_logical_lines(filename, filedata=None, *args, **kwargs):
        if filedata is None:
            key = os.path.normpath(filename)
            if key in REDIRECT:
                filedata = REDIRECT[key]
                if not filedata:
                    return []
        return orig_lll(filename, filedata, *args, **kwargs)

    renpy.lexer.list_logical_lines = list_logical_lines

    # scanstrings.scan() descarta archivos que no existen en disco.
    real_exists = os.path.exists

    path_proxy = types.ModuleType("rl_path_proxy")
    path_proxy.__dict__.update(os.path.__dict__)
    path_proxy.exists = lambda p: (os.path.normpath(p) in REDIRECT) or real_exists(p)

    os_proxy = types.ModuleType("rl_os_proxy")
    os_proxy.__dict__.update(os.__dict__)
    os_proxy.path = path_proxy

    ss.os = os_proxy


# ---------------------------------------------------------------------------
# Comprobación de fuentes tipográficas
# ---------------------------------------------------------------------------

def font_has_chars(data, chars):
    """Devuelve el conjunto de caracteres de `chars` que tiene la fuente, o None."""

    if len(data) < 12 or data[:4] in (b"ttcf", b"wOFF", b"wOF2"):
        return None

    num_tables = struct.unpack(">H", data[4:6])[0]
    cmap = None
    for i in range(num_tables):
        rec = data[12 + 16 * i:28 + 16 * i]
        if rec[:4] == b"cmap":
            cmap = struct.unpack(">I", rec[8:12])[0]
    if cmap is None:
        return None

    wanted = [ord(c) for c in chars]
    found = set()
    n = struct.unpack(">H", data[cmap + 2:cmap + 4])[0]

    for i in range(n):
        _pid, _eid, so = struct.unpack(">HHI", data[cmap + 4 + 8 * i:cmap + 12 + 8 * i])
        st = cmap + so
        fmt = struct.unpack(">H", data[st:st + 2])[0]

        if fmt == 4:
            segx2 = struct.unpack(">H", data[st + 6:st + 8])[0]
            seg = segx2 // 2
            ends = struct.unpack(">%dH" % seg, data[st + 14:st + 14 + segx2])
            so_ = st + 16 + segx2
            starts = struct.unpack(">%dH" % seg, data[so_:so_ + segx2])
            do_ = so_ + segx2
            deltas = struct.unpack(">%dh" % seg, data[do_:do_ + segx2])
            ro_ = do_ + segx2
            ros = struct.unpack(">%dH" % seg, data[ro_:ro_ + segx2])

            for c in wanted:
                for j in range(seg):
                    if starts[j] <= c <= ends[j]:
                        if ros[j] == 0:
                            glyph = (c + deltas[j]) & 0xFFFF
                        else:
                            addr = ro_ + 2 * j + ros[j] + 2 * (c - starts[j])
                            glyph = struct.unpack(">H", data[addr:addr + 2])[0]
                            if glyph:
                                glyph = (glyph + deltas[j]) & 0xFFFF
                        if glyph:
                            found.add(c)
                        break

        elif fmt == 12:
            ngroups = struct.unpack(">I", data[st + 12:st + 16])[0]
            for k in range(ngroups):
                a, b, gid = struct.unpack(">III", data[st + 16 + 12 * k:st + 28 + 12 * k])
                for c in wanted:
                    if a <= c <= b and gid + (c - a) != 0:
                        found.add(c)

    return set(chr_(c) for c in found)


def chr_(c):
    try:
        return unichr(c)  # noqa: F821 (Python 2)
    except NameError:
        return chr(c)


def check_fonts(renpy):
    gamedir = os.path.normpath(renpy.config.gamedir)
    used = set()

    def add_used(v):
        if isinstance(v, (str, text_type)) and v.lower().endswith((".ttf", ".otf")):
            used.add(v.replace("\\", "/"))

    try:
        gui = getattr(renpy.store, "gui", None)
        if gui is not None:
            for k, v in vars(gui).items():
                if "font" in k:
                    add_used(v)
    except Exception:
        pass

    for sname in ("default", "say_dialogue", "say_label", "button_text", "choice_button_text"):
        try:
            add_used(getattr(renpy.store.style, sname).font)
        except Exception:
            pass

    rv = []
    seen = set()
    for d, fn in renpy.loader.listdirfiles():
        fn = fn.replace("\\", "/")
        if d is not None and os.path.normpath(d) != gamedir:
            continue
        if not fn.lower().endswith((".ttf", ".otf")) or fn in seen:
            continue
        seen.add(fn)
        try:
            has = font_has_chars(loader_read(renpy, fn), SPANISH_CHARS)
        except Exception:
            has = None
        if has is None:
            missing = None
        else:
            missing = u"".join(c for c in SPANISH_CHARS if c not in has)
        rv.append({
            "font": fn,
            "used": fn in used or os.path.basename(fn) in set(os.path.basename(u) for u in used),
            "missing": missing,
        })

    return rv


# ---------------------------------------------------------------------------
# Comprobaciones de lo traducido (modo verify)
# ---------------------------------------------------------------------------

def bracket_error(s):
    i = 0
    n = len(s)
    while i < n:
        c = s[i]
        if c == "[":
            if i + 1 < n and s[i + 1] == "[":
                i += 2
                continue
            depth = 0
            j = i
            while j < n:
                if s[j] == "[":
                    depth += 1
                elif s[j] == "]":
                    depth -= 1
                    if depth == 0:
                        break
                j += 1
            if j >= n:
                return "Corchete '[' sin cerrar"
            i = j + 1
            continue
        i += 1
    return None


def text_error(renpy, s):
    try:
        e = renpy.text.extras.check_text_tags(s)
    except Exception as ex:
        e = text_type(ex)
    if e:
        return to_text(e)
    return bracket_error(s)


def verify(renpy):
    t = renpy.game.script.translator
    errors = []
    say_count = 0
    string_count = 0

    def say_texts(node):
        block = node.block if hasattr(node, "block") else [node]
        for n in block:
            what = getattr(n, "what", None)
            if isinstance(what, (str, text_type)):
                yield n, what

    for key, node in list(t.language_translates.items()):
        ident, lang = key
        if lang != LANG:
            continue

        originals = []
        orig = t.default_translates.get(ident)
        if orig is not None:
            originals = [w for _n, w in say_texts(orig)]

        for idx, (n, what) in enumerate(say_texts(node)):
            say_count += 1
            e = text_error(renpy, what)
            if e:
                src = originals[idx] if idx < len(originals) else None
                if src is not None and text_error(renpy, src):
                    continue  # el original ya tenía ese "error" (etiquetas propias del juego)
                errors.append({
                    "file": to_text(getattr(n, "filename", "")),
                    "line": getattr(n, "linenumber", 0),
                    "text": to_text(what),
                    "error": e,
                })

    stl = t.strings[LANG]
    for old, new in list(stl.translations.items()):
        string_count += 1
        e = text_error(renpy, new)
        if e and not text_error(renpy, old):
            loc = stl.translation_loc.get(old, ("", 0)) if hasattr(stl, "translation_loc") else ("", 0)
            errors.append({
                "file": to_text(loc[0]),
                "line": loc[1],
                "text": to_text(new),
                "error": e,
            })

    return {"says": say_count, "strings": string_count, "errors": errors}


# ---------------------------------------------------------------------------
# Enganche al comando translate
# ---------------------------------------------------------------------------

class NullWriter(object):
    def write(self, s):
        pass

    def close(self):
        pass


def install(renpy):
    g = renpy.translation.generation
    commands = renpy.arguments.commands
    orig_command = commands["translate"]

    items = {}      # texto -> tipo
    order = []
    current = ["dialogue"]
    translations = {}
    untranslated = [0]
    written = []

    def remember(s):
        if s not in items:
            items[s] = current[0]
            order.append(s)

    def collect_filter(s):
        remember(s)
        return s

    def apply_filter(s):
        rv = translations.get(s)
        if rv is None:
            untranslated[0] += 1
            return s
        return rv

    orig_wt = g.write_translates
    orig_ws = g.write_strings

    def write_translates(*args, **kwargs):
        current[0] = "dialogue"
        return orig_wt(*args, **kwargs)

    def write_strings(*args, **kwargs):
        current[0] = "string"
        return orig_ws(*args, **kwargs)

    g.write_translates = write_translates
    g.write_strings = write_strings

    if hasattr(g, "todo"):
        g.todo = False

    def command():
        try:
            prepare_sources(renpy)
            install_source_patches(renpy)

            if MODE in ("collect", "verify"):
                null = NullWriter()
                g.open_tl_file = lambda fn: null
                g.null_filter = collect_filter
                orig_command()

                res = {
                    "ok": True,
                    "mode": MODE,
                    "version": to_text(getattr(renpy, "version_only", "") or getattr(renpy, "version", "")),
                    "gamedir": to_text(renpy.config.gamedir),
                    "items": [{"text": to_text(s), "kind": items[s]} for s in order],
                    "no_source": [to_text(i) for i in NO_SOURCE],
                    "archived_sources": len([1 for i in REDIRECT_ORDER if REDIRECT[i]]),
                }

                if MODE == "collect":
                    try:
                        res["fonts"] = check_fonts(renpy)
                    except Exception:
                        res["fonts"] = []
                        res["fonts_error"] = traceback.format_exc()
                    res["languages"] = sorted(to_text(i) for i in renpy.game.script.translator.languages if i)
                else:
                    res["verify"] = verify(renpy)

                write_result(res)
                return False

            if MODE == "apply":
                with io.open(INP, "r", encoding="utf-8") as f:
                    translations.update(json.load(f))

                g.null_filter = apply_filter

                orig_close = g.close_tl_files

                def close_tl_files():
                    for fn in list(g.tl_file_cache.keys()):
                        written.append(to_text(fn))
                    return orig_close()

                g.close_tl_files = close_tl_files
                orig_command()

                write_result({
                    "ok": True,
                    "mode": MODE,
                    "files": written,
                    "untranslated": untranslated[0],
                })
                return False

            write_result({"ok": False, "error": "Modo desconocido: " + MODE})
            return False

        except BaseException:
            write_result({"ok": False, "error": to_text(traceback.format_exc())})
            return False

    commands["translate"] = command


def main():
    mod = load_launcher()

    if BASEDIR not in sys.path:
        sys.path.append(BASEDIR)

    import renpy

    orig_import_all = renpy.import_all

    def import_all():
        orig_import_all()
        install(renpy)

    renpy.import_all = import_all

    try:
        mod.main()
    finally:
        if not _result_written[0]:
            write_result({
                "ok": False,
                "error": "Ren'Py terminó sin ejecutar el comando de traducción. Revisa traceback.txt / log.txt del juego.",
            })


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except BaseException:
        if not _result_written[0]:
            write_result({"ok": False, "error": to_text(traceback.format_exc())})
        raise
