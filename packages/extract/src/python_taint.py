"""Taint analysis of Python for `pflow extract` (used by python_facts.py), the twin of typescript-taint.ts.

Untrusted data (Flask, Django and FastAPI requests, route parameters, input(), sys.argv) is followed to
the sinks where it does harm (shell commands, eval/exec, SQL, file paths, HTML, redirects, pickle and
yaml.load, outgoing requests) unless a sanitiser or an allow-list check stops it. Assignments,
concatenation, f-strings, % and .format, members and the calls of the same file carry the data
(each function gets a summary: which parameters reach which sinks, which ones its result carries).
Data does not flow across files. The flows follow TaintFlowFact in ir.ts.
"""
import ast
import re
from collections import namedtuple

ALL_KINDS = ["command-injection", "code-injection", "sql-injection", "path-traversal", "xss", "open-redirect", "deserialization", "ssrf"]
MAX_FLOWS = 3
MAX_STEPS = 16

SOURCES = re.compile(r"^((?:self\.)?(?:request|req))\.(args|form|json|values|data|files|cookies|headers|GET|POST|FILES|COOKIES|META|body|query_params|path_params|query_string)(?=$|[.\[])")
CALL_SOURCES = re.compile(r"^((?:self\.)?(?:request|req)\.(get_json|get_data)|input)$")
ROUTE_DECORATOR = re.compile(r"\.(route|get|post|put|patch|delete|api_route|websocket)$")
NUMERIC_ANNOTATIONS = {"int", "float", "bool", "UUID", "uuid.UUID", "date", "datetime"}

DATABASE = re.compile(r"(^|\.)(cursor|cur|conn|connection|db|database|session|engine|objects|sql|client|tx)$", re.I)
SQL_TEXT = re.compile(r"\b(select\s[\s\S]*\sfrom|insert\s+into|update\s[\s\S]*\sset|delete\s+from|where)\b", re.I)
ORIGIN_FIXED = re.compile(r"^(?:[a-z][\w+.-]*://[^/?#]+[/?#]|/[^/\\]|[\w-]+[/?#])", re.I)
SAFE_LOADERS = re.compile(r"(Safe|CSafe|Base)Loader$")

# (kind, canonical callee, positional arguments checked (None: all), keyword arguments checked, condition)
SINKS = [
    ("command-injection", re.compile(r"^os\.(system|popen)$"), [0], ["command", "cmd"], None),
    ("command-injection", re.compile(r"^subprocess\.(run|call|check_call|check_output|Popen)$"), [0], ["args"], "shell"),
    ("command-injection", re.compile(r"^subprocess\.(getoutput|getstatusoutput)$"), [0], ["cmd"], None),
    ("code-injection", re.compile(r"^(eval|exec|compile)$"), [0], ["source"], "builtin"),
    ("sql-injection", re.compile(r"\.(execute|executemany|executescript|raw|mogrify)$"), [0], ["sql", "query", "raw_query"], "database"),
    ("sql-injection", re.compile(r"^sqlalchemy\.(text|sql\.text)$"), [0], ["text"], None),
    ("path-traversal", re.compile(r"^(open|io\.open|codecs\.open)$"), [0], ["file", "filename"], "builtin"),
    ("path-traversal", re.compile(r"^(flask\.send_file|os\.(remove|unlink|rmdir|removedirs|listdir)|(starlette|fastapi)\.responses\.FileResponse)$"), [0], ["path", "path_or_file"], None),
    ("path-traversal", re.compile(r"^shutil\.(rmtree|copy|copyfile|copy2|copytree|move)$"), [0, 1], ["src", "dst", "path"], None),
    ("xss", re.compile(r"^((flask|markupsafe|jinja2)\.Markup|flask\.render_template_string|django\.utils\.safestring\.mark_safe)$"), [0], ["source"], None),
    ("xss", re.compile(r"^((starlette|fastapi)\.responses\.HTMLResponse|django\.http\.HttpResponse|flask\.make_response)$"), [0], ["content"], "string"),
    ("open-redirect", re.compile(r"^(flask\.redirect|django\.shortcuts\.redirect|django\.http\.HttpResponseRedirect|(starlette|fastapi)\.responses\.RedirectResponse)$"), [0], ["location", "to", "url"], "url"),
    ("deserialization", re.compile(r"^(pickle|cPickle|_pickle|dill|marshal|shelve|jsonpickle)\.(loads|load|decode|open|Unpickler)$"), [0], ["data"], None),
    ("deserialization", re.compile(r"^yaml\.(load|load_all)$"), [0], ["stream"], "loader"),
    ("deserialization", re.compile(r"^yaml\.(unsafe_load|unsafe_load_all|full_load)$"), [0], ["stream"], None),
    ("ssrf", re.compile(r"^(requests|httpx)\.(get|post|put|patch|delete|head|options)$"), [0], ["url"], "url"),
    ("ssrf", re.compile(r"^(requests|httpx)\.request$"), [1], ["url"], "url"),
    ("ssrf", re.compile(r"^(urllib\.request|urllib2)\.(urlopen|Request)$"), [0], ["url"], "url"),
]
PATH_METHODS = re.compile(r"^(read_text|read_bytes|write_text|write_bytes|unlink|rmdir|open)$")

SANITISERS = [
    (re.compile(r"^(int|float|bool|len|abs|round|uuid\.UUID)$"), ALL_KINDS),
    (re.compile(r"^(shlex|pipes)\.quote$"), ["command-injection"]),
    (re.compile(r"^(html\.escape|markupsafe\.escape|flask\.escape|cgi\.escape|bleach\.clean|django\.utils\.html\.escape|escape)$"), ["xss"]),
    (re.compile(r"^(os\.path\.basename|werkzeug\.utils\.secure_filename|werkzeug\.secure_filename|secure_filename)$"), ["path-traversal"]),
    (re.compile(r"^urllib\.parse\.(quote|quote_plus|urlencode)$"), ["xss", "open-redirect", "ssrf"]),
]
PROPAGATORS = re.compile(r"^(str|bytes|os\.path\.(join|abspath|normpath|realpath|expanduser)|pathlib\.(Path|PurePath)|urllib\.parse\.(unquote|unquote_plus|urljoin)|json\.loads|base64\.(b64decode|urlsafe_b64decode)|list|tuple|dict|set|sorted|reversed)$")
NON_STRING_METHODS = re.compile(r"^(startswith|endswith|isdigit|isalnum|isalpha|isnumeric|isdecimal|isidentifier|count|find|rfind|index|rindex|__contains__)$")
ARGUMENT_METHODS = re.compile(r"^(format|join|replace|append|extend|add|update|insert|setdefault|format_map)$")
MUTATING_METHODS = re.compile(r"^(append|extend|add|update|insert|setdefault)$")
GUARD_METHODS = re.compile(r"^(isdigit|isalnum|isalpha|isnumeric|isdecimal|isidentifier)$")


def path_of(node):
    """`a.b.c`, `a['b']`, `a[0]`: the member path an expression reads, or None."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = path_of(node.value)
        return f"{base}.{node.attr}" if base is not None else None
    if isinstance(node, ast.Subscript):
        base = path_of(node.value)
        if base is None:
            return None
        index = node.slice
        if isinstance(index, ast.Constant) and isinstance(index.value, str):
            return f"{base}.{index.value}"
        return f"{base}[{index.value if isinstance(index, ast.Constant) else '*'}]"
    return None


def source_of(path):
    m = SOURCES.match(path)
    if m:
        return f"{m.group(1)}.{m.group(2)}"
    return "sys.argv" if re.match(r"^sys\.argv(?=$|[.\[])", path) else None


def union(*values):
    out = []
    for value in values:
        for flow in value:
            if len(out) < MAX_FLOWS and not any(o["origin"] == flow["origin"] for o in out):
                out.append(flow)
    return out


def append_step(steps, step):
    last = steps[-1] if steps else None
    if last and last["loc"]["line"] == step["loc"]["line"]:
        same = last["value"] == step["value"] or last["value"].endswith(" → " + step["value"])
        return steps[:-1] + [dict(last, value=last["value"] if same else f"{last['value']} → {step['value']}")]
    out = steps + [step]
    return [out[0]] + out[-(MAX_STEPS - 1):] if len(out) > MAX_STEPS else out


def join_steps(first, then):
    for step in then:
        first = append_step(first, step)
    return first


def with_traits(value, **traits):
    return [dict(f, **traits) for f in value]


def sanitised(value, kinds):
    return [dict(f, clean=sorted(set(f["clean"]) | set(kinds))) for f in value]


def concatenated(pieces, literal_text):
    """pieces: (literal or None, value). A string; SQL when its text is; whether its start fixes a URL's origin."""
    sql = bool(SQL_TEXT.search(literal_text))
    path_only = fixed_start(pieces)
    return [dict(f, str=True, sql=bool(f.get("sql")) or sql, pathOnly=path_only) for f in union(*[v for _, v in pieces])]


def fixed_start(pieces):
    for literal, value in pieces:
        if literal == "":
            continue
        if literal is not None:
            return bool(ORIGIN_FIXED.match(literal))
        return all(f.get("pathOnly") for f in value)
    return False


def literal_text(node):
    return " ".join(n.value for n in ast.walk(node) if isinstance(n, ast.Constant) and isinstance(n.value, str))


def merge_envs(branches):
    merged = {}
    for branch in branches:
        for name, value in branch.items():
            merged[name] = union(merged.get(name, []), value)
    return merged


def guard_of(test):
    """An allow-list check: (member path, holds when the test is true)."""
    if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
        inner = guard_of(test.operand)
        return (inner[0], not inner[1]) if inner else None
    if isinstance(test, ast.BoolOp):
        return bool_guard(test)
    if isinstance(test, ast.Compare) and len(test.ops) == 1:
        return compare_guard(test)
    if isinstance(test, ast.Call):
        return call_guard(test)
    return None


def bool_guard(test):
    guards = [guard_of(v) for v in test.values]
    if all(guards) and len({g for g in guards}) == 1:
        return guards[0]
    wanted = isinstance(test.op, ast.And)
    return next((g for g in guards if g and g[1] == wanted), None)


def compare_guard(test):
    op, right = test.ops[0], test.comparators[0]
    name = path_of(test.left)
    if name is None:
        return None
    if isinstance(op, (ast.In, ast.NotIn)) and isinstance(right, (ast.Name, ast.Attribute, ast.List, ast.Tuple, ast.Set)):
        return (name, isinstance(op, ast.In))
    if isinstance(op, (ast.Eq, ast.NotEq)) and isinstance(right, ast.Constant):
        return (name, isinstance(op, ast.Eq))
    return None


def call_guard(call):
    func = call.func
    if isinstance(func, ast.Attribute) and GUARD_METHODS.match(func.attr) and not call.args:
        name = path_of(func.value)
        return (name, True) if name else None
    if isinstance(func, ast.Attribute) and func.attr in ("match", "fullmatch") and call.args:
        name = path_of(call.args[-1])
        return (name, True) if name else None
    return None


def terminates(stmts):
    if not stmts:
        return False
    last = stmts[-1]
    if isinstance(last, (ast.Return, ast.Raise, ast.Continue, ast.Break)):
        return True
    return isinstance(last, ast.Expr) and isinstance(last.value, ast.Call) and re.search(r"(^|\.)(abort|exit)$", path_of(last.value.func) or "") is not None


def imports_of(tree):
    """Local names bound to modules or their members: `sp` -> `subprocess`, `system` -> `os.system`."""
    names = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            names.update(imported_names(node))
    return names


def imported_names(node):
    if isinstance(node, ast.Import):
        return {a.asname or a.name.split(".")[0]: a.name if a.asname else a.name.split(".")[0] for a in node.names}
    return {a.asname or a.name: f"{node.module}.{a.name}" for a in node.names} if node.module else {}


def canonical(name):
    """Re-exports: `werkzeug.utils.secure_filename`, `flask.helpers.redirect` and the like."""
    return re.sub(r"^(flask)\.(helpers|wrappers)\.", r"\1.", re.sub(r"^markupsafe\._native\.", "markupsafe.", name))


def route_pattern(decorator):
    """The URL pattern of a route decorator (`@app.route("/x/<name>")`, `@router.get("/x/{name}")`)."""
    if isinstance(decorator, ast.Call) and ROUTE_DECORATOR.search(path_of(decorator.func) or "") and decorator.args:
        first = decorator.args[0]
        return first.value if isinstance(first, ast.Constant) and isinstance(first.value, str) else None
    return None


def pattern_parameters(pattern):
    """Parameters of a URL pattern: "" for those a converter makes numbers (`<int:id>`)."""
    routed = {}
    for converter, name in re.findall(r"<(?:(\w+):)?(\w+)>", pattern):
        routed[name] = "" if converter in ("int", "float", "uuid") else f"route parameter {name}"
    for name in re.findall(r"\{(\w+)(?::[^}]*)?\}", pattern):
        routed[name] = f"route parameter {name}"
    return routed


def annotation_of(arg):
    return ast.unparse(arg.annotation) if arg.annotation is not None else ""


def is_flask_view(fn):
    return any(isinstance(d, ast.Call) and (path_of(d.func) or "").endswith(".route") for d in fn.decorator_list)


def is_function(node):
    return isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))


CallSite = namedtuple("CallSite", "node callee args keywords receiver")


class Scope:
    """The function analysed: the subject of its findings, and its summary as it is built."""

    def __init__(self, name, sinks, owner=None, view=False):
        self.name = name
        self.sinks = sinks
        self.returns = []
        self.owner = owner
        self.view = view


class Expressions:
    """What untrusted data each expression holds, and the sinks it reaches on the way."""

    def __init__(self, analysis):
        self.a = analysis
        comprehension = self.eval_comprehension
        sequence = self.eval_list
        self.handlers = {
            ast.BinOp: self.eval_bin_op, ast.JoinedStr: self.eval_joined_str, ast.IfExp: self.eval_if_exp, ast.BoolOp: self.eval_bool_op,
            ast.Await: self.eval_await, ast.Starred: self.eval_await, ast.NamedExpr: self.eval_named_expr, ast.List: sequence, ast.Tuple: sequence,
            ast.Set: sequence, ast.Dict: self.eval_dict, ast.Lambda: self.eval_lambda, ast.ListComp: comprehension, ast.SetComp: comprehension,
            ast.GeneratorExp: comprehension, ast.DictComp: comprehension, ast.Call: self.eval_call,
        }

    def eval(self, node, env, scope):
        path = path_of(node)
        if path is not None:
            return self.eval_path(node, path, env, scope)
        handler = self.handlers.get(type(node))
        if handler is not None:
            return handler(node, env, scope)
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.expr):
                self.eval(child, env, scope)
        return []

    def eval_path(self, node, path, env, scope):
        if path in env:
            return env[path]
        source = source_of(path)
        if source:
            return [{"origin": source, "steps": [self.a.step(node, path)], "clean": [], "str": path != source}]
        if isinstance(node, ast.Subscript):
            self.eval(node.slice, env, scope)
        if not isinstance(node, (ast.Attribute, ast.Subscript)):
            return []
        return with_traits(self.eval(node.value, env, scope), str=True)

    def eval_bin_op(self, node, env, scope):
        left, right = self.eval(node.left, env, scope), self.eval(node.right, env, scope)
        if isinstance(node.op, ast.Add) or (isinstance(node.op, ast.Mod) and self.is_text(node.left, left)):
            return concatenated([(literal(node.left), left), (literal(node.right), right)], literal_text(node))
        return []

    def is_text(self, node, value):
        return bool(value) or (isinstance(node, ast.Constant) and isinstance(node.value, str)) or isinstance(node, ast.JoinedStr)

    def eval_joined_str(self, node, env, scope):
        pieces = [(v.value, []) if isinstance(v, ast.Constant) else (None, self.eval(v.value, env, scope)) for v in node.values]
        return concatenated(pieces, literal_text(node))

    def eval_if_exp(self, node, env, scope):
        self.eval(node.test, env, scope)
        return union(self.eval(node.body, env, scope), self.eval(node.orelse, env, scope))

    def eval_bool_op(self, node, env, scope):
        return union(*[self.eval(v, env, scope) for v in node.values])

    def eval_await(self, node, env, scope):
        return self.eval(node.value, env, scope)

    def eval_named_expr(self, node, env, scope):
        value = self.eval(node.value, env, scope)
        self.a.bind(node.target, value, env, node)
        return value

    def eval_list(self, node, env, scope):
        return union(*[self.eval(e, env, scope) for e in node.elts])

    def eval_dict(self, node, env, scope):
        return with_traits(union(*[self.eval(v, env, scope) for v in node.values if v is not None]), str=False)

    def eval_lambda(self, node, env, scope):
        inner = dict(env)
        for arg in node.args.args:
            inner[arg.arg] = []
        self.eval(node.body, inner, Scope(f"{scope.name} lambda", scope.sinks, scope.owner))
        return []

    def eval_comprehension(self, node, env, scope):
        inner = dict(env)
        for gen in node.generators:
            self.a.bind(gen.target, with_traits(self.eval(gen.iter, inner, scope), str=True), inner, gen.iter)
        parts = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
        return union(*[self.eval(p, inner, scope) for p in parts])

    def eval_call(self, node, env, scope):
        callee = self.a.callee_of(node.func)
        args = [self.eval(a, env, scope) for a in node.args]
        keywords = {k.arg: self.eval(k.value, env, scope) for k in node.keywords}
        receiver = self.eval(node.func.value, env, scope) if isinstance(node.func, ast.Attribute) else []
        if CALL_SOURCES.match(callee):
            return [{"origin": f"{callee}()", "steps": [self.a.step(node, f"{callee}()")], "clean": [], "str": True}]
        self.check_sinks(CallSite(node, callee, args, keywords, receiver), scope)
        kinds = next((k for pattern, k in SANITISERS if pattern.match(callee)), None)
        if kinds is not None:
            return [] if kinds is ALL_KINDS else sanitised(union(receiver, *args), kinds)
        local = self.a.call_local(node, args, scope)
        if local is not None:
            return local
        return self.propagated(node, callee, args + list(keywords.values()), receiver, env)

    def propagated(self, node, callee, args, receiver, env):
        if PROPAGATORS.match(callee):
            return with_traits(union(*args), str=True, path=callee.startswith("pathlib") or callee.startswith("os.path"))
        method = node.func.attr if isinstance(node.func, ast.Attribute) else None
        if method is None or NON_STRING_METHODS.match(method):
            return []
        target = path_of(node.func.value)
        if MUTATING_METHODS.match(method) and target is not None and union(*args):
            env[target] = union(env.get(target, []), *args)
        carried = union(receiver, *args) if ARGUMENT_METHODS.match(method) else receiver
        return with_traits(carried, str=True)

    def check_path_methods(self, node, receiver, scope):
        """`Path(name).read_text()` and the like."""
        if isinstance(node.func, ast.Attribute) and PATH_METHODS.match(node.func.attr):
            for flow in receiver:
                if flow.get("path"):
                    self.a.reach(flow, "path-traversal", f"Path.{node.func.attr}", node, scope)

    def check_sinks(self, site, scope):
        node, callee, args, keywords = site.node, site.callee, site.args, site.keywords
        self.check_path_methods(node, site.receiver, scope)
        spec = next((s for s in SINKS if s[1].search(callee) and self.applies(s, node, callee)), None)
        if spec is None:
            return
        kind, _, positions, names, condition = spec
        checked = [args[i] for i in (positions if positions is not None else range(len(args))) if i < len(args)] + [keywords[k] for k in names if k in keywords]
        for value in checked:
            for flow in value:
                if self.accepts(condition, flow, node):
                    self.a.reach(flow, kind, callee, node, scope)

    def applies(self, spec, node, callee):
        condition = spec[4]
        if condition == "builtin":
            return "." not in callee and callee not in self.a.local_names
        if condition == "shell":
            return any(k.arg == "shell" and isinstance(k.value, ast.Constant) and k.value.value is True for k in node.keywords)
        if condition == "loader":
            loader = next((k.value for k in node.keywords if k.arg == "Loader"), node.args[1] if len(node.args) > 1 else None)
            return loader is None or not SAFE_LOADERS.search(path_of(loader) or "")
        return True

    def accepts(self, condition, flow, node):
        if condition == "database":
            return bool(flow.get("sql")) or bool(DATABASE.search(path_of(node.func.value) or "")) if isinstance(node.func, ast.Attribute) else bool(flow.get("sql"))
        if condition == "string":
            return bool(flow.get("str"))
        if condition == "url":
            return not flow.get("pathOnly")
        return True


def literal(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


class FileTaint:
    """The flows of untrusted data to sinks in one parsed file."""

    def __init__(self, tree, file, lines):
        self.tree = tree
        self.file = file
        self.lines = lines
        self.flows = []
        self.reported = set()
        self.functions = {}  # name or Class.method -> node
        self.names = {}  # id(node) -> (name, owner, node)
        self.summaries = {}
        self.imports = imports_of(tree)
        self.local_names = {n.name for n in ast.walk(tree) if is_function(n) or isinstance(n, ast.ClassDef)}
        self.expressions = Expressions(self)
        self.statements = {
            ast.Assign: self.walk_assign, ast.AnnAssign: self.walk_ann_assign, ast.AugAssign: self.walk_aug_assign, ast.Expr: self.walk_expr,
            ast.Raise: self.walk_raise, ast.Return: self.walk_return, ast.If: self.walk_if, ast.For: self.walk_for, ast.AsyncFor: self.walk_for,
            ast.While: self.walk_while, ast.With: self.walk_with, ast.AsyncWith: self.walk_with, ast.Try: self.walk_try, ast.Match: self.walk_match,
        }
        if hasattr(ast, "TryStar"):
            self.statements[ast.TryStar] = self.walk_try

    def run(self):
        self.collect(self.tree, None)
        self.walk(self.tree.body, {}, Scope("<module>", []))
        for name, owner, fn in list(self.names.values()):
            self.summary_of(fn)
        return self.flows

    def collect(self, node, owner):
        for child in ast.iter_child_nodes(node):
            if is_function(child):
                name = f"{owner}.{child.name}" if owner else child.name
                self.functions.setdefault(name, child)
                self.names[id(child)] = (name, owner, child)
                self.collect(child, None)
            elif isinstance(child, ast.ClassDef):
                self.collect(child, child.name)
            else:
                self.collect(child, owner)

    def callee_of(self, func):
        path = path_of(func)
        if path is None:
            return f"?.{func.attr}" if isinstance(func, ast.Attribute) else ""
        head, _, rest = path.partition(".")
        module = self.imports.get(head)
        return canonical(f"{module}.{rest}" if module and rest else module or path)

    # ------------------------------------------------------------ functions
    def summary_of(self, fn):
        known = self.summaries.get(id(fn))
        if known is not None:
            return known if known != "busy" else {"returns": [], "sinks": []}
        self.summaries[id(fn)] = "busy"
        name, owner, _ = self.names[id(fn)]
        scope = Scope(name, [], owner, view=is_flask_view(fn))
        env = {}
        self.bind_parameters(fn, owner, env)
        self.walk(fn.body, env, scope)
        summary = {"returns": scope.returns, "sinks": scope.sinks}
        self.summaries[id(fn)] = summary
        return summary

    def bind_parameters(self, fn, owner, env):
        params = fn.args.posonlyargs + fn.args.args + fn.args.kwonlyargs
        static = any(path_of(d) == "staticmethod" for d in fn.decorator_list)
        if owner and not static and params:
            params = params[1:]
        routed = self.route_parameters(fn)
        for i, arg in enumerate(params):
            source = routed.get(arg.arg)
            flow = {"origin": source if source else i, "steps": [], "clean": [], "str": True if source else None}
            self.bind(ast.Name(id=arg.arg, lineno=arg.lineno), [] if source == "" else [flow], env, arg)

    def route_parameters(self, fn):
        """Parameters a route decorator fills from the URL (Flask `<name>`, FastAPI `{name}`) or the query (FastAPI `str`)."""
        routed = {}
        for d in fn.decorator_list:
            pattern = route_pattern(d)
            if pattern is None:
                continue
            routed.update(pattern_parameters(pattern))
            if not path_of(d.func).endswith(".route"):
                routed.update({a.arg: f"query parameter {a.arg}" for a in fn.args.args if annotation_of(a) == "str" and a.arg not in routed})
        for arg in fn.args.args:
            if arg.arg in routed and annotation_of(arg) in NUMERIC_ANNOTATIONS:
                routed[arg.arg] = ""
        return routed

    def call_local(self, call, args, scope):
        func = call.func
        if isinstance(func, ast.Name):
            name = func.id
        elif isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id in ("self", "cls") and scope.owner:
            name = f"{scope.owner}.{func.attr}"
        else:
            return None
        fn = self.functions.get(name)
        if fn is None:
            return None
        summary = self.summary_of(fn)
        call_step = self.step(call, f"{name}()")
        for sink in summary["sinks"]:
            for flow in args[sink["param"]] if sink["param"] < len(args) else []:
                self.reach_through(flow, sink, call_step, scope)
        return union(*[self.returned(r, args, call_step) for r in summary["returns"]])

    def reach_through(self, flow, sink, call_step, scope):
        if sink["kind"] in flow["clean"]:
            return
        steps = join_steps(append_step(flow["steps"], call_step), sink["steps"])
        if isinstance(flow["origin"], int):
            scope.sinks.append(dict(sink, param=flow["origin"], steps=steps))
        else:
            self.report({"kind": sink["kind"], "source": flow["origin"], "sink": sink["sink"], "function": sink["function"], "line": sink["line"], "steps": steps})

    def returned(self, r, args, call_step):
        if not isinstance(r["origin"], int):
            return [dict(r, steps=append_step(r["steps"], call_step))]
        out = []
        for f in args[r["origin"]] if r["origin"] < len(args) else []:
            out.append(dict(f, steps=join_steps(append_step(f["steps"], call_step), r["steps"]), clean=sorted(set(f["clean"]) | set(r["clean"])),
                            str=r["str"] if r.get("str") is not None else f.get("str"), pathOnly=r["pathOnly"] if r.get("pathOnly") is not None else f.get("pathOnly"),
                            sql=bool(r.get("sql") or f.get("sql")), path=bool(r.get("path") or f.get("path"))))
        return out

    def reach(self, flow, kind, sink, node, scope):
        if kind in flow["clean"]:
            return
        steps = append_step(flow["steps"], self.step(node, sink))
        if isinstance(flow["origin"], int):
            scope.sinks.append({"param": flow["origin"], "kind": kind, "sink": sink, "function": scope.name, "line": node.lineno, "steps": steps})
        else:
            self.report({"kind": kind, "source": flow["origin"], "sink": sink, "function": scope.name, "line": node.lineno, "steps": steps})

    def report(self, flow):
        key = (flow["kind"], flow["line"], flow["sink"])
        if key in self.reported:
            return
        self.reported.add(key)
        line = flow.pop("line")
        self.flows.append(dict(flow, loc={"file": self.file, "line": line}))

    def step(self, node, value):
        line = getattr(node, "lineno", 1)
        text = self.lines[line - 1].strip()[:160] if 0 < line <= len(self.lines) else ""
        return {"loc": {"file": self.file, "line": line}, "text": text, "value": value}

    # ------------------------------------------------------------ statements
    def walk(self, stmts, env, scope):
        for s in stmts:
            handler = self.statements.get(type(s))
            if handler is not None:
                handler(s, env, scope)

    def walk_assign(self, s, env, scope):
        value = self.expressions.eval(s.value, env, scope)
        for target in s.targets:
            self.bind(target, value, env, s)

    def walk_ann_assign(self, s, env, scope):
        if s.value is not None:
            self.bind(s.target, self.expressions.eval(s.value, env, scope), env, s)

    def walk_aug_assign(self, s, env, scope):
        right = self.expressions.eval(s.value, env, scope)
        old = self.expressions.eval(s.target, env, scope)
        value = concatenated([(None, old), (literal(s.value), right)], literal_text(s.value)) if isinstance(s.op, (ast.Add, ast.Mod)) else []
        self.bind(s.target, value, env, s)

    def walk_expr(self, s, env, scope):
        self.expressions.eval(s.value, env, scope)

    def walk_raise(self, s, env, scope):
        if s.exc is not None:
            self.expressions.eval(s.exc, env, scope)

    def walk_return(self, s, env, scope):
        value = self.expressions.eval(s.value, env, scope) if s.value is not None else []
        scope.returns = union(scope.returns, value)
        if scope.view:
            for flow in value:
                if flow.get("str"):
                    self.reach(flow, "xss", "response body", s, scope)

    def walk_if(self, s, env, scope):
        self.expressions.eval(s.test, env, scope)
        guard = guard_of(s.test)
        yes, no = dict(env), dict(env)
        if guard:
            (yes if guard[1] else no)[guard[0]] = []
        self.walk(s.body, yes, scope)
        self.walk(s.orelse, no, scope)
        live = ([] if terminates(s.body) else [yes]) + ([] if terminates(s.orelse) else [no])
        self.replace(env, merge_envs(live or [yes, no]))

    def walk_for(self, s, env, scope):
        self.bind(s.target, with_traits(self.expressions.eval(s.iter, env, scope), str=True), env, s)
        self.walk(s.body, env, scope)
        self.walk(s.orelse, env, scope)

    def walk_while(self, s, env, scope):
        self.expressions.eval(s.test, env, scope)
        self.walk(s.body, env, scope)
        self.walk(s.orelse, env, scope)

    def walk_with(self, s, env, scope):
        for item in s.items:
            value = self.expressions.eval(item.context_expr, env, scope)
            if item.optional_vars is not None:
                self.bind(item.optional_vars, value, env, s)
        self.walk(s.body, env, scope)

    def walk_try(self, s, env, scope):
        self.walk(s.body, env, scope)
        for handler in s.handlers:
            if handler.name:
                env[handler.name] = []
            self.walk(handler.body, env, scope)
        self.walk(s.orelse, env, scope)
        self.walk(s.finalbody, env, scope)

    def walk_match(self, s, env, scope):
        self.expressions.eval(s.subject, env, scope)
        branches = [dict(env)]
        for case in s.cases:
            branch = dict(env)
            self.walk(case.body, branch, scope)
            branches.append(branch)
        self.replace(env, merge_envs(branches))

    def replace(self, env, merged):
        env.clear()
        env.update(merged)

    def bind(self, target, value, env, at):
        """A variable, member path or the names of an unpacking bound to a value."""
        if isinstance(target, (ast.Tuple, ast.List)):
            for element in target.elts:
                self.bind(element, with_traits(value, str=True), env, at)
            return
        if isinstance(target, ast.Starred):
            self.bind(target.value, value, env, at)
            return
        path = path_of(target)
        if path is None:
            return
        env[path] = [dict(f, steps=append_step(f["steps"], self.step(at, path))) for f in value]
        if isinstance(target, (ast.Attribute, ast.Subscript)) and value:
            base = path_of(target.value)
            if base is not None:
                env[base] = union(env.get(base, []), with_traits(value, str=False))


def taint_flows(tree, file, lines):
    """The flows of untrusted data to sinks in one parsed file."""
    return FileTaint(tree, file, lines).run()
