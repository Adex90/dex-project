#!/usr/bin/env python3
"""Writes docs/openapi.json from the backend's source: the routes of Route A, what each one
takes and answers, and who may call it.

    python3 scripts/openapi.py            # writes docs/openapi.json
    python3 scripts/openapi.py --check    # fails if the file is not what the source says (CI)

It reads backend/src: each router's `.route(...)`, each handler's signature and guards, and
the serde structs they name. Descriptions are the code's own comments, in Spanish. The
prototype modules (MODULOS_PROTOTIPO) are left out: off by default, their routes answer 404.
backend/tests/openapi.rs checks the file against the running router. Standard library only.
"""

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "backend" / "src"
OUT = ROOT / "docs" / "openapi.json"
METHODS = ("get", "post", "put", "patch", "delete")

GUARDS = {
    "exigir_cliente": "client",
    "exigir_operador": "operator",
    "exigir_operador_o_auditor": "operator or auditor",
    "exigir_cumplimiento": "compliance officer",
    "exigir_cumplimiento_o_auditor": "compliance officer or auditor",
}

# Routes that ask for step-up only for some of their requests, and when.
CONDITIONAL_STEP_UP = {"/api/v1/ifpe/oro/convertir": "to sell gold (`GOLD_TO_*`)"}
TAGS = {
    "health": "Health probes",
    "auth": "Sign-in, two-step verification, passkeys, sessions, step-up",
    "kyc": "Onboarding: identity, company record, beneficiaries",
    "vault": "The client's vault: balances, live channel",
    "ifpe": "Peso account and allocated gold",
    "wealth": "Withdrawals, documents, taxes, activity, notifications",
    "spei": "SPEI transfers, and the provider's signed webhooks",
    "reserva": "Proof of Reserve (public) and inclusion proofs",
    "legal": "Agreements in force and their acceptance",
    "empresa": "Business treasury roles",
    "operaciones": "Operations console (staff)",
    "auditoria": "Ledger verification (staff)",
    "aml": "Compliance console (staff)",
}

# ---------------------------------------------------------------------------- reading Rust


def strip_comments(text):
    """Code without its comments; string literals stay."""
    return re.sub(r'("(?:[^"\\]|\\.)*")|//[^\n]*|/\*.*?\*/', lambda m: m[1] or "", text, flags=re.S)


def balanced(text, start, opening, closing):
    """The index just after the bracket that closes the one at `start`."""
    depth, i, quoted = 0, start, False
    while i < len(text):
        c = text[i]
        if quoted:
            if c == "\\":
                i += 1
            elif c == '"':
                quoted = False
        elif c == '"':
            quoted = True
        elif c == opening:
            depth += 1
        elif c == closing:
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    raise ValueError(f"unbalanced {opening}{closing}")


def split_top(text, separator=","):
    """Splits at the separators that are outside every bracket."""
    parts, depth, last = [], 0, 0
    for i, c in enumerate(text):
        if c in "<([{":
            depth += 1
        elif c in ")]}" or (c == ">" and text[i - 1] not in "-="):
            depth -= 1
        elif c == separator and depth == 0:
            parts.append(text[last:i])
            last = i + 1
    parts.append(text[last:])
    return [p.strip() for p in parts if p.strip()]


def doc_above(text, start):
    """The `///` comment above an item, as sentences without code links."""
    lines = []
    for line in reversed(text[:start].splitlines()):
        s = line.strip()
        if s.startswith("///"):
            lines.append(s[3:].strip())
        elif s.startswith("#[") or s.endswith(")]") or s.startswith("//"):
            continue
        else:
            break
    return tidy("\n".join(reversed(lines)))


def tidy(text):
    text = re.sub(r"\[`([^`\]]+)`\](\([^)]*\))?", r"`\1`", text)
    text = re.sub(r"(?<!\n)\n(?![\n\-*])", " ", text)
    return re.sub(r"[ \t]+", " ", text).strip()


class Item:
    def __init__(self, kind, name, file, attrs, body, doc, generics):
        self.kind, self.name, self.file, self.attrs, self.body = kind, name, file, attrs, body
        self.doc, self.generics = doc, generics


FILES = {p: p.read_text() for p in sorted(SRC.rglob("*.rs"))}
ITEMS = {}
for path, source in FILES.items():
    code = source.split("\n#[cfg(test)]\nmod ")[0]
    pattern = r"(?m)^(?P<attrs>(?:#\[[^\n]*(?:\n(?![#/p])[^\n]*)*\]\n)*)(?:pub(?:\([^)]*\))? )?(?P<kind>struct|enum|type) (?P<name>\w+)(?P<generics><[^>{(]*>)?"
    for m in re.finditer(pattern, code):
        rest = m.end()
        opening = re.compile(r"\s*(?:where[^{;]*)?([{(;=])").match(code, rest)
        if not opening:
            continue
        kind, at = m["kind"], opening.start(1)
        if opening[1] == "{":
            body = code[at + 1 : balanced(code, at, "{", "}") - 1]
        elif opening[1] == "(":
            kind, body = "tuple", code[at + 1 : balanced(code, at, "(", ")") - 1]
        elif opening[1] == "=":
            kind, body = "alias", code[at + 1 : code.index(";", at)].strip()
        else:
            body = ""
        ITEMS.setdefault(m["name"], []).append(
            Item(kind, m["name"], path, m["attrs"], body, doc_above(code, m.start()), m["generics"] or "")
        )
    # enum_texto! { Name { Variant => "TEXT", ... } }: enums written by a macro of the code.
    for m in re.finditer(r"(?m)^enum_texto!\s*[({]", code):
        ends = {"{": "}", "(": ")"}[code[m.end() - 1]]
        inner = code[m.end() : balanced(code, m.end() - 1, code[m.end() - 1], ends) - 1]
        for name in re.finditer(r"(?m)^\s*(\w+) \{", inner):
            texts = re.findall(r'\w+ => "([^"]+)"', inner[name.end() : balanced(inner, name.end() - 1, "{", "}")])
            body = ", ".join(f'#[serde(rename = "{t}")] V{i}' for i, t in enumerate(texts))
            ITEMS.setdefault(name[1], []).append(Item("enum", name[1], path, "", body, doc_above(inner, name.start(1)), ""))


def imported_from(path, name):
    """The module path a file imports `name` from, if it says."""
    text = strip_comments(FILES[path])
    for use in re.findall(r"\buse ([^;]+);", text):
        for full in expand_use(re.sub(r"\s+", "", use.replace(" as ", "=>"))):
            if full.split("=>")[-1].split("::")[-1] == name:
                return full.split("=>")[0].split("::")
    return None


def expand_use(use):
    brace = use.find("{")
    if brace < 0:
        return [use]
    prefix, inner = use[:brace], use[brace + 1 : balanced(use, brace, "{", "}") - 1]
    return [prefix + e for part in split_top(inner) for e in expand_use(part)]


def find_item(name, path):
    """The struct or enum called `name`, as the file at `path` sees it."""
    qualifier = name.split("::")[:-1]
    short = name.split("::")[-1]
    found = ITEMS.get(short, [])
    if not qualifier:
        for item in found:
            if item.file == path:
                return item
        full = imported_from(path, short) or []
        qualifier = full[:-1]
        if full and full[-1] != short:  # `use a::B as C`
            found = ITEMS.get(full[-1], [])
    if len(found) > 1 and qualifier:
        for item in found:
            parts = list(item.file.relative_to(SRC).with_suffix("").parts)
            if parts[-1] == "mod":
                parts.pop()
            if qualifier[-1] in parts[-1:]:
                return item
    return found[0] if found else None


# ------------------------------------------------------------------------------- schemas

SCHEMAS, NAMES, UNKNOWN = {}, {}, set()
STRING = {"type": "string"}
SIMPLE = {
    "String": STRING,
    "str": STRING,
    "char": STRING,
    "bool": {"type": "boolean"},
    "Uuid": {"type": "string", "format": "uuid"},
    "Decimal": {"type": "string", "pattern": r"^-?\d+(\.\d+)?$", "description": "Exact decimal, as a string."},
    "NaiveDate": {"type": "string", "format": "date"},
    "NaiveTime": {"type": "string"},
    "DateTime": {"type": "string", "format": "date-time"},
    "IpAddr": STRING,
    "Value": {},
    "PgInterval": STRING,
    "Zeroizing": STRING,
}
for integer in ("i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "usize", "isize"):
    SIMPLE[integer] = {"type": "integer"} | ({} if integer[0] == "i" else {"minimum": 0})
for number in ("f32", "f64"):
    SIMPLE[number] = {"type": "number"}


def nullable(schema):
    if "type" in schema and isinstance(schema["type"], str):
        return schema | {"type": [schema["type"], "null"]}
    return {"anyOf": [schema, {"type": "null"}]} if schema else {}


def schema_of(rust, path, bound=None):
    rust = re.sub(r"&\s*('\w+)?\s*(mut )?", "", rust).strip()
    m = re.match(r"^([\w:]+)\s*(?:<(.*)>)?$", rust, flags=re.S)
    if not m:
        if rust.startswith("["):
            return {"type": "array", "items": schema_of(rust[1:-1].split(";")[0], path, bound)}
        if rust.startswith("("):
            return {"type": "array", "prefixItems": [schema_of(p, path, bound) for p in split_top(rust[1:-1])]}
        UNKNOWN.add(rust)
        return {}
    name, args = m[1], [a for a in split_top(m[2] or "") if not a.startswith("'")]
    short = name.split("::")[-1]
    if bound and short in bound:
        return bound[short]
    if short in ("Option",):
        return nullable(schema_of(args[0], path, bound))
    if short in ("Vec", "HashSet", "BTreeSet"):
        return {"type": "array", "items": schema_of(args[0], path, bound)}
    if short in ("HashMap", "BTreeMap", "Map"):
        return {"type": "object", "additionalProperties": schema_of(args[1], path, bound) if len(args) > 1 else {}}
    if short in ("Box", "Arc", "Cow", "Json", "Zeroizing") and args:
        return schema_of(args[0], path, bound)
    item = find_item(name, path)
    if item is None:
        if short in SIMPLE:
            return dict(SIMPLE[short])
        UNKNOWN.add(name)
        return {}
    key = (item.file, item.name, tuple(args))
    if key not in NAMES:
        wanted = item.name + "".join(re.sub(r"\W", "", a.split("::")[-1]) for a in args)
        if wanted in SCHEMAS:
            wanted = item.file.stem.capitalize() + wanted
        NAMES[key] = wanted
        SCHEMAS[wanted] = {}
        params = [p for p in split_top(item.generics[1:-1]) if not p.startswith("'")]
        inner = {p.split(":")[0].strip(): schema_of(a, path, bound) for p, a in zip(params, args)}
        SCHEMAS[wanted] = build(item, inner)
    return {"$ref": f"#/components/schemas/{NAMES[key]}"}


def serde(attrs):
    """{'rename': 'x', 'default': True, ...} of every #[serde(...)]."""
    result = {}
    for m in re.finditer(r"#\[serde\(", attrs):
        inner = attrs[m.end() : balanced(attrs, m.end() - 1, "(", ")") - 1]
        for part in split_top(inner):
            key, _, value = part.partition("=")
            result[key.strip()] = value.strip().strip('"') or True
            nested = re.match(r"rename_all\(serialize = \"(\w+)\"", part)
            if nested:
                result["rename_all"] = nested[1]
    return result


def recase(name, style, variant):
    words = re.findall(r"[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])", name) if variant else name.split("_")
    words = [w.lower() for w in words]
    return {
        "snake_case": "_".join(words),
        "SCREAMING_SNAKE_CASE": "_".join(words).upper(),
        "kebab-case": "-".join(words),
        "camelCase": words[0] + "".join(w.capitalize() for w in words[1:]),
        "lowercase": "".join(words),
        "UPPERCASE": "".join(words).upper(),
        "PascalCase": "".join(w.capitalize() for w in words),
    }.get(style, name)


def members(body):
    """(attributes, doc, text) of each field or variant."""
    for part in split_members(body):
        doc = tidy("\n".join(l.strip()[3:].strip() for l in part.splitlines() if l.strip().startswith("///")))
        code = strip_comments(part).strip()
        attrs = ""
        while code.startswith("#["):
            end = balanced(code, 1, "[", "]")
            attrs, code = attrs + code[:end] + "\n", code[end:].strip()
        if code:
            yield attrs, doc, re.sub(r"^pub(\([^)]*\))?\s+", "", code)


def split_members(body):
    parts, depth, last, i = [], 0, 0, 0
    while i < len(body):
        if body.startswith("//", i):
            i = body.find("\n", i)
            if i < 0:
                break
            continue
        c = body[i]
        if c == '"':
            i += 1
            while body[i] != '"':
                i += 2 if body[i] == "\\" else 1
        elif c in "<([{":
            depth += 1
        elif c in ")]}" or (c == ">" and body[i - 1] not in "-="):
            depth -= 1
        elif c == "," and depth == 0:
            parts.append(body[last:i])
            last = i + 1
        i += 1
    parts.append(body[last:])
    return parts


def fields_of(body, attrs, path, bound):
    style = attrs.get("rename_all")
    properties, required, flat = {}, [], []
    for raw, doc, code in members(body):
        own = serde(raw)
        if own.get("skip") or own.get("skip_serializing") or own.get("skip_deserializing"):
            continue
        name, _, rust = code.partition(":")
        name = name.strip().removeprefix("r#")
        if not rust:
            continue
        schema = schema_of(rust, path, bound)
        if own.get("flatten"):
            flat.append(schema)
            continue
        name = own.get("rename") or (recase(name, style, False) if style else name)
        optional = rust.strip().startswith("Option<")
        if doc:
            schema = ({"allOf": [schema]} if "$ref" in schema else dict(schema)) | {"description": doc}
        properties[name] = schema
        if not optional and "default" not in own and "default" not in attrs and "skip_serializing_if" not in own:
            required.append(name)
    result = {"type": "object", "properties": properties}
    if required:
        result["required"] = required
    if attrs.get("deny_unknown_fields"):
        result["additionalProperties"] = False
    return {"allOf": [*flat, result]} if flat else result


def build(item, bound):
    attrs = serde(item.attrs)
    custom = re.search(rf"impl(?:<[^>]*>)? (?:serde::)?(?:Serialize|Deserialize<'\w+>) for {item.name}\b", FILES[item.file])
    if item.kind == "alias":
        schema = schema_of(item.body, item.file, bound)
    elif item.kind == "tuple":
        parts = [code for _, _, code in members(item.body)]
        schema = dict(STRING) if custom else schema_of(parts[0], item.file, bound) if parts else {}
    elif item.kind == "enum":
        schema = dict(STRING) if custom else enum_of(item, attrs, bound)
    else:
        schema = fields_of(item.body, attrs, item.file, bound)
    if item.doc:
        schema = ({"allOf": [schema]} if "$ref" in schema else schema) | {"description": item.doc}
    return schema


def enum_of(item, attrs, bound):
    style, tag, content = attrs.get("rename_all"), attrs.get("tag"), attrs.get("content")
    units, others = [], []
    for raw, _, code in members(item.body):
        own = serde(raw)
        if own.get("skip"):
            continue
        ident = re.match(r"\w+", code)[0]
        name = own.get("rename") or (recase(ident, style, True) if style else ident)
        rest = code[len(ident) :].strip()
        if rest.startswith("{"):
            inner = fields_of(rest[1 : balanced(rest, 0, "{", "}") - 1], own, item.file, bound)
        elif rest.startswith("("):
            inner = schema_of([c for _, _, c in members(rest[1:-1])][0], item.file, bound)
        elif tag:
            inner = {"type": "object", "properties": {}}
        else:
            units.append(name)
            continue
        if attrs.get("untagged"):
            others.append(inner)
        elif tag and content:
            others.append({"type": "object", "properties": {tag: {"const": name}, content: inner}, "required": [tag]})
        elif tag:
            label = {"type": "object", "properties": {tag: {"const": name}}, "required": [tag]}
            others.append({"allOf": [label, inner]} if inner.get("properties") != {} else label)
        else:
            others.append({"type": "object", "properties": {name: inner}, "required": [name]})
    if not others:
        return {"type": "string", "enum": units}
    return {"oneOf": ([{"type": "string", "enum": units}] if units else []) + others}


# -------------------------------------------------------------------------------- routes


def routers():
    """(file, path, method, handler) of every route mounted without the prototype modules."""
    main = strip_comments(FILES[SRC / "routes" / "mod.rs"])
    always, _, _ = main.partition("if prototipo {")
    always += main.partition("if prototipo {")[2].partition("}")[2]
    mounted = [m for m in re.findall(r"\b(\w+)::(?:rutas|webhooks)\(", always)]
    for path, method, handler in chains(main):
        yield SRC / "routes" / "mod.rs", path, method, handler, ""
    for module in dict.fromkeys(mounted):
        file = SRC / "routes" / f"{module}.rs"
        text = strip_comments(FILES[file])
        for name in ("rutas", "webhooks"):
            m = re.search(rf"pub fn {name}\([^)]*\) -> Router<AppState> \{{", text)
            if not m:
                continue
            body = text[m.end() : balanced(text, m.end() - 1, "{", "}") - 1]
            # `if !prototipo { return rutas; }`: what follows is prototype only.
            body = re.split(r"if !prototipo \{", body)[0]
            for path, method, handler in chains(body):
                yield file, "/api/v1" + path, method, handler, name


def chains(text):
    for m in re.finditer(r"\.route\(", text):
        inner = text[m.end() : balanced(text, m.end() - 1, "(", ")") - 1]
        path, _, service = inner.partition(",")
        path = path.strip().strip('"')
        for method, handler in re.findall(r"(?<!\w)(get|post|put|patch|delete)\(\s*([\w:]+)\s*\)", service):
            yield path, method, handler


def function(name, file):
    """(file, signature arguments, return type, body, doc) of a handler."""
    if "::" in name:
        module, name = name.split("::")[-2:]
        file = SRC / "routes" / f"{module}.rs"
    text = FILES[file]
    m = re.search(rf"(?m)^(?:pub(?:\([^)]*\))? )?async fn {name}\s*(?:<[^>]*>)?\(", text)
    if not m:
        raise SystemExit(f"handler {name} not found in {file}")
    end = balanced(text, m.end() - 1, "(", ")")
    brace = text.index("{", end)
    answer = strip_comments(text[end:brace]).strip().removeprefix("->").strip()
    body = strip_comments(text[brace : balanced(text, brace, "{", "}")])
    return file, split_top(strip_comments(text[m.end() : end - 1])), answer, body, doc_above(text, m.start())


def guard_text(file, body):
    """The handler's body and those of the helpers of its file that take the session."""
    text = strip_comments(FILES[file])
    seen = body
    for helper in set(re.findall(r"\b(\w+)\(&?u\b", body)):
        m = re.search(rf"fn {helper}\s*\(", text)
        if m:
            brace = text.index("{", m.end())
            seen += text[brace : balanced(text, brace, "{", "}")]
    return seen


# Handlers whose name says it all and carry no comment. A new one without a comment, or a
# row in the table of routes/mod.rs, stops the generator.
SUMMARIES = {
    ("get", "/api/v1/aml/propuestas"): "Propuestas de cambio a los parámetros y reglas PLD",
    ("post", "/api/v1/aml/propuestas"): "Propone un cambio a los parámetros o reglas PLD: otra persona de cumplimiento lo decide",
    ("get", "/api/v1/auditoria/ledger/ifpe"): "Verifica la cadena de hashes del ledger de pesos",
    ("get", "/api/v1/auditoria/ledger/mercado"): "Verifica la cadena de hashes del ledger del mercado",
    ("get", "/api/v1/auditoria/ledger/sofom"): "Verifica la cadena de hashes del ledger de la SOFOM",
    ("get", "/api/v1/auth/security/preferences"): "Preferencias de seguridad: los minutos de inactividad antes de cerrar la sesión",
    ("get", "/api/v1/empresa/operaciones"): "Operaciones de la empresa y quién las pidió",
    ("get", "/api/v1/ifpe/cuenta"): "La cuenta en pesos: su CLABE y sus saldos",
    ("get", "/api/v1/ifpe/movimientos"): "Los movimientos de la cuenta en pesos",
    ("post", "/api/v1/ifpe/transferencias"): "Transfiere pesos a otro cliente por su CLABE",
    ("post", "/api/v1/kyc/empresa/beneficiarios-controladores/{id}/baja"): "Da de baja a un beneficiario controlador de la empresa",
    ("get", "/api/v1/legal/contratos"): "Los contratos en vigor, con su texto completo y su SHA-256",
    ("post", "/api/v1/operaciones/kyc/{cliente_id}"): "El dictamen de un expediente de identidad",
    ("post", "/api/v1/operaciones/retenciones"): "Retiene o libera saldo de una cuenta",
    ("post", "/api/v1/reserva/cortes"): "Publica un corte de Proof of Reserve",
    ("get", "/api/v1/reserva/cortes/ultimo"): "El último corte de Proof of Reserve publicado",
    ("get", "/api/v1/reserva/estado"): "La reserva ahora: lo que se debe a los clientes, lo que se tiene y dónde",
    ("post", "/api/v1/reserva/verificar"): "Verifica una prueba de inclusión contra un corte publicado",
    ("get", "/api/v1/spei/conciliacion"): "Conciliación de los SPEI por estado: cuántas órdenes y cuánto",
    ("get", "/api/v1/tablero"): "El resumen de la bóveda del cliente",
    ("get", "/api/v1/vault/ws"): "La bóveda en vivo, por WebSocket",
    ("get", "/api/v1/wealth/contratos"): "Los contratos que aceptó el cliente",
    ("get", "/api/v1/wealth/contratos/{id}"): "Un contrato aceptado, con su texto",
    ("get", "/api/v1/wealth/contratos/{id}/pdf"): "Un contrato aceptado, en PDF y sellado",
    ("get", "/api/v1/yo"): "Quién es el titular de la sesión, con qué rol y en qué estado",
}


def table():
    """{(method, path): what it is for} from the route table at the top of routes/mod.rs."""
    result = {}
    for line in FILES[SRC / "routes" / "mod.rs"].splitlines():
        m = re.match(r"^//! \| ([A-Z/]+)\s*\| (.+?) \| (.+) \|$", line)
        if not m:
            continue
        first = None
        for quoted in re.findall(r"`([^`]+)`", m[2]):
            route = quoted.split("?")[0].replace("\\|", "|")
            if not route.startswith("/api"):  # "…/aceptar`, `/rechazar": the last part changes
                route = first.rsplit("/", 1)[0] + "/" + route.split("/")[-1] if first else route
            first = first or route
            options = re.search(r"\{(\w+(?:,\w+)+)\}", route)
            for one in options[1].split(",") if options else [None]:
                full = route.replace(options[0], one) if options else route
                for method in m[1].split("/"):
                    use = m[3].partition(": ")[2] if ": " in m[3] else ""
                    result[method.lower(), full] = use[:1].upper() + use[1:]
    return result


TABLE = table()


def operation(file, path, method, handler, router):
    file, args, answer, body, doc = function(handler, file)
    doc = doc or TABLE.get((method, path)) or SUMMARIES.get((method, path), "")
    if not doc:
        raise SystemExit(f"{method.upper()} {path}: say what it is for, in a comment above {handler} ({file.name})")
    op = {"operationId": f"{file.stem}_{handler.split('::')[-1]}", "tags": [tag_of(path)]}
    parameters, session, enrolling = [], False, False
    names = re.findall(r"\{(\w+)\}", path)
    for arg in args:
        _, _, rust = arg.partition(":") if not re.match(r"^\w+\(", arg) else arg.partition("):")
        rust = rust.strip()
        kind = re.match(r"(?:\w+::)*(\w+)(?:<(.*)>)?$", rust, flags=re.S)
        if not kind:
            continue
        if kind[1] == "Usuario":
            session = True
        elif kind[1] == "IdentidadMfa":
            session = enrolling = True
        elif kind[1] == "Path":
            types = split_top(kind[2][1:-1]) if kind[2].startswith("(") else [kind[2]]
            for name, rust_type in zip(names, types):
                parameters.append({"name": name, "in": "path", "required": True, "schema": schema_of(rust_type, file)})
        elif kind[1] == "Query":
            parameters += query_parameters(kind[2], file)
        elif kind[1] in ("Json", "JsonOpcional"):
            op["requestBody"] = {
                "required": kind[1] == "Json",
                "content": {"application/json": {"schema": schema_of(kind[2], file)}},
            }
        elif kind[1] == "Cuerpo":
            op["requestBody"] = {"required": True, "content": {"application/json": {"schema": {"type": "object"}}}}
    if len([p for p in parameters if p["in"] == "path"]) != len(names):
        known = {p["name"] for p in parameters}
        parameters += [{"name": n, "in": "path", "required": True, "schema": dict(STRING)} for n in names if n not in known]

    checks = guard_text(file, body)
    roles = [text for guard, text in GUARDS.items() if re.search(rf"\b{guard}\(", checks)]
    access = []
    if router == "webhooks":
        op["security"] = [{"providerSignature": []}]
        access.append("the provider, by its signature")
    elif session or path.startswith("/api/v1/aml/"):
        op["security"] = [{"sessionCookie": [], "sessionId": []}, {"bearer": []}]
        if enrolling:
            access.append("any session, or the enrollment token that signing in gives to staff without a second factor")
        else:
            access.append(" or ".join(roles) if roles else "any session")
        if "exigir_step_up" in checks:
            when = CONDITIONAL_STEP_UP.get(path)
            access.append(f"{when + ', ' if when else ''}with a step-up check in the last 5 minutes (else 403 `STEP_UP_REQUERIDO`)")
            op["x-step-up"] = when or True
    else:
        op["security"] = []
        access.append("public")
    op["x-access"] = roles or [access[0]]
    op["summary"] = first_sentence(doc)
    op["description"] = "\n\n".join(p for p in (f"**Access:** {', '.join(access)}.", doc) if p)
    if parameters:
        op["parameters"] = parameters
    op["responses"] = responses(answer, body, file, session or router == "webhooks", bool(names), path)
    return op


def query_parameters(rust, file):
    item = find_item(rust, file)
    if item is None:
        UNKNOWN.add(f"Query<{rust}>")
        return []
    schema = fields_of(item.body, serde(item.attrs), item.file, None)
    result = []
    for name, inner in schema["properties"].items():
        inner = dict(inner)
        entry = {"name": name, "in": "query", "required": name in schema.get("required", [])}
        if "description" in inner:
            entry["description"] = inner.pop("description")
        if isinstance(inner.get("type"), list):
            inner["type"] = inner["type"][0]
        elif "anyOf" in inner:
            inner = inner["anyOf"][0]
        elif list(inner) == ["allOf"]:
            inner = inner["allOf"][0]
        result.append(entry | {"schema": inner})
    return result


def responses(answer, body, file, authenticated, has_id, path):
    answer = re.sub(r"^(?:AppResult|Result)<(.*)>$", r"\1", answer, flags=re.S)
    if answer.endswith(", AppError"):
        answer = answer[: -len(", AppError")]
    parts = split_top(answer[1:-1]) if answer.startswith("(") else [answer]
    payload = next((p for p in parts if p.startswith("Json<")), None)
    content = {"content": {"application/json": {"schema": schema_of(payload[5:-1], file)}}} if payload else {}
    codes = []
    if "StatusCode" in parts:
        if "status_de(" in body or "respuesta(" in body or "StatusCode::OK" in body and "CREATED" in body:
            codes = [("201", "Done now."), ("200", "Repeated: the same request was already done.")]
        else:
            named = re.findall(r"StatusCode::(CREATED|ACCEPTED|NO_CONTENT|OK)\b", body)
            codes = [({"CREATED": "201", "ACCEPTED": "202", "NO_CONTENT": "204"}.get(n, "200"), "Done.") for n in named[:1]]
    if "StatusCode::NO_CONTENT" in body and not codes:
        codes = [("204", "Done.")]
    if answer == "Response" or "impl IntoResponse" in answer:
        if path.endswith("/pdf") or path.endswith(".pdf"):
            content = {"content": {"application/pdf": {"schema": {"type": "string", "format": "binary"}}}}
        elif path.endswith(".csv"):
            content = {"content": {"text/csv": {"schema": dict(STRING)}}}
        elif "/ws" in path:
            codes = [("101", "Switching to a WebSocket.")]
    result = {}
    for code, text in codes or [("200", "OK.")]:
        result[code] = {"description": text} | ({} if code in ("101", "204") else content)
    errors = ["400", "429", "500"] + (["401", "403"] if authenticated else []) + (["404"] if has_id else [])
    if path in ("/salud", "/vivo"):
        errors = ["503"] if path == "/salud" else []
    for code in sorted(errors):
        result[code] = {"$ref": f"#/components/responses/E{code}"}
    if errors and path != "/salud":
        result["default"] = {"$ref": "#/components/responses/Rule"}
    return result


def first_sentence(doc):
    text = re.split(r"(?<=[^.]\.)\s|\n", doc)[0].strip() if doc else ""
    text = re.sub(r"\s*\(`\w+`\)", "", text).rstrip(".:")
    return text if len(text) <= 160 else text[:157].rsplit(" ", 1)[0] + "…"


def tag_of(path):
    first = path.removeprefix("/api/v1/").split("/")[0]
    return {"/salud": "health", "/vivo": "health", "yo": "auth", "tablero": "vault"}.get(path if "/" in path[:1] and "api" not in path else first, first if first in TAGS else "vault")


ERRORS = {
    "E400": "The request cannot be read: malformed JSON, an unknown field, a number where a decimal string goes.",
    "E401": "No valid session (`NO_AUTENTICADO`), or a webhook signature that does not verify (`FIRMA_INVALIDA`).",
    "E403": "The session may not do this: another role, `MFA_REQUERIDO`, `STEP_UP_REQUERIDO`.",
    "E404": "It does not exist, or it is not this client's: the two are not told apart.",
    "E429": "Per-IP limit (`REINTENTAR`): wait what `Retry-After` says.",
    "E500": "Internal error. The detail goes to the log, never here.",
    "E503": "Not ready: the database does not answer.",
    "Rule": "Any other refusal, with the same envelope: a business rule (409, 422) or a service that is off or down (503).",
}


def document():
    paths = {}
    for file, path, method, handler, router in routers():
        paths.setdefault(path, {})[method] = operation(file, path, method, handler, router)
    envelope = {"application/json": {"schema": {"$ref": "#/components/schemas/Error"}}}
    SCHEMAS["Error"] = {
        "type": "object",
        "description": "Every error, whatever its origin.",
        "required": ["error"],
        "properties": {
            "error": {
                "type": "object",
                "required": ["codigo", "mensaje"],
                "properties": {
                    "codigo": {"type": "string", "description": "Stable code, for programs."},
                    "mensaje": {"type": "string", "description": "In Spanish, for people."},
                },
            }
        },
    }
    seen = {}
    for path, methods in paths.items():
        for method, op in methods.items():
            if op["operationId"] in seen:
                op["operationId"] += "_" + method
            seen[op["operationId"]] = path
    version = re.search(r'(?m)^version = "([^"]+)"', (ROOT / "backend/Cargo.toml").read_text())[1]
    return {
        "openapi": "3.1.0",
        "info": {
            "title": "Synthetic Capital API (Route A)",
            "version": version,
            "description": "Generated from the backend's source by scripts/openapi.py: do not edit. Descriptions are the "
            "code's own comments, in Spanish. The prototype modules are left out: they are off by default.\n\n"
            "Amounts are decimal strings, never numbers. What moves money takes an idempotency key: a repetition "
            "answers 200 with the original result, and the same key with other data answers 409. Bodies are at most "
            "64 KB, except identity verification.",
            "license": {"name": "Proprietary", "identifier": "LicenseRef-Proprietary"},
        },
        "servers": [{"url": "http://localhost:8080", "description": "Local development"}],
        "tags": [{"name": n, "description": d} for n, d in TAGS.items() if any(n in o["tags"] for p in paths.values() for o in p.values())],
        "paths": dict(sorted(paths.items())),
        "components": {
            "securitySchemes": {
                "sessionCookie": {
                    "type": "apiKey",
                    "in": "cookie",
                    "name": "__Host-sc_sesion_<session id>",
                    "description": "Set by signing in, one per session: HttpOnly, Secure, SameSite=Strict.",
                },
                "sessionId": {"type": "apiKey", "in": "header", "name": "X-Sesion-Id", "description": "Which session's cookie to use."},
                "bearer": {"type": "http", "scheme": "bearer", "bearerFormat": "JWT", "description": "The same token, for clients that are not a browser."},
                "providerSignature": {
                    "type": "apiKey",
                    "in": "header",
                    "name": "X-Spei-Firma",
                    "description": "HMAC-SHA256 of the raw body with a timestamp (`X-Kyc-Firma` on /kyc/webhook).",
                },
            },
            "responses": {name: {"description": text, "content": envelope} for name, text in ERRORS.items()},
            "schemas": dict(sorted(SCHEMAS.items())),
        },
    }


def main():
    text = json.dumps(document(), ensure_ascii=False, indent=1) + "\n"
    if UNKNOWN:
        raise SystemExit(f"types the generator does not know: {sorted(UNKNOWN)}")
    if "--check" in sys.argv[1:]:
        if not OUT.exists() or OUT.read_text() != text:
            raise SystemExit("docs/openapi.json is not what the source says: run python3 scripts/openapi.py and commit it")
        print("docs/openapi.json is up to date")
        return
    OUT.write_text(text)
    spec = json.loads(text)
    operations = sum(len(p) for p in spec["paths"].values())
    print(f"{OUT.relative_to(ROOT)}: {operations} operations on {len(spec['paths'])} paths, {len(spec['components']['schemas'])} schemas")


if __name__ == "__main__":
    main()
