/**
 * Bug patterns of Python found on the statements of each file: the tokens of the shared lexer
 * (tokens.ts) grouped into logical lines, with their indentation and the scope (module, class or
 * function) they are in. Python's own parser is not needed, so they run without python3.
 */
import { deleteLines, isPasswordName, isSecretName, nestedQuantifier, shorten, type Bug, type TextEdit } from './bug.js';
import type { Token } from './tokens.js';

interface Statement {
    tokens: Token[];
    line: number;
    endLine: number;
    indent: number;
    scope: 'module' | 'class' | 'function';
    /** The innermost function around the statement. */
    owner?: string;
}

interface Ctx {
    text: string;
    statements: Statement[];
    bugs: Bug[];
}

type Check = (s: Statement, i: number, ctx: Ctx) => void;

export function pythonBugs(text: string, tokens: Token[]): Bug[] {
    const ctx: Ctx = { text, statements: statementsOf(text, tokens), bugs: [] };
    ctx.statements.forEach((s, i) => {
        for (const check of CHECKS) check(s, i, ctx);
    });
    return ctx.bugs;
}

// ---------------------------------------------------------------- statements

const OPEN = new Set(['(', '[', '{']);
const CLOSE = new Set([')', ']', '}']);
const endLineOf = (t: Token) => t.line + (t.text.match(/\n/g)?.length ?? 0);

/** Logical lines: a new one starts on a new line outside brackets (unless the line ends with a backslash), or after `;`. */
function statementsOf(text: string, tokens: Token[]): Statement[] {
    const lines = text.split('\n');
    const groups: Token[][] = [];
    let depth = 0;
    let last: Token | undefined;
    for (const t of tokens) {
        const continued = last && (depth > 0 || endLineOf(last) === t.line || lines[endLineOf(last) - 1]?.trimEnd().endsWith('\\'));
        if (!continued || (t.text === ';' && depth === 0)) groups.push([]);
        if (OPEN.has(t.text)) depth++;
        else if (CLOSE.has(t.text)) depth = Math.max(0, depth - 1);
        if (t.text !== ';' || depth > 0) groups[groups.length - 1].push(t);
        last = t;
    }
    return withScopes(groups.filter(g => g.length > 0), lines);
}

/** Each statement's indentation and scope, from the def and class headers around it. */
function withScopes(groups: Token[][], lines: string[]): Statement[] {
    const stack: Array<{ indent: number; kind: 'class' | 'function'; name: string }> = [];
    return groups.map(tokens => {
        const line = tokens[0].line;
        const indent = (/^[ \t]*/.exec(lines[line - 1] ?? '')?.[0] ?? '').length;
        while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
        const owner = [...stack].reverse().find(s => s.kind === 'function')?.name;
        const statement: Statement = { tokens, line, endLine: endLineOf(tokens[tokens.length - 1]), indent, scope: stack[stack.length - 1]?.kind ?? 'module', owner };
        const header = headerOf(tokens);
        if (header) stack.push({ indent, ...header });
        return statement;
    });
}

function headerOf(tokens: Token[]): { kind: 'class' | 'function'; name: string } | undefined {
    const i = tokens[0].text === 'async' ? 1 : 0;
    const keyword = tokens[i]?.text;
    if (keyword !== 'def' && keyword !== 'class') return undefined;
    return { kind: keyword === 'def' ? 'function' : 'class', name: tokens[i + 1]?.text ?? '' };
}

/** The statements of the block opened by statement i (deeper indented), leaving out nested functions and classes. */
function blockOf(ctx: Ctx, i: number): Statement[] {
    const opener = ctx.statements[i];
    const out: Statement[] = [];
    let nested = Infinity;
    for (let k = i + 1; k < ctx.statements.length && ctx.statements[k].indent > opener.indent; k++) {
        const s = ctx.statements[k];
        if (s.indent <= nested) nested = Infinity;
        if (nested !== Infinity) continue;
        if (headerOf(s.tokens)) nested = s.indent;
        else out.push(s);
    }
    return out;
}

// ---------------------------------------------------------------- helpers

function report(ctx: Ctx, rule: string, s: Statement, more: Partial<Bug> = {}): void {
    ctx.bugs.push({ rule, line: s.line, code: shorten(ctx.text.slice(s.tokens[0].start, end(s.tokens[s.tokens.length - 1]))), ...more });
}

const end = (t: Token) => t.start + t.text.length;
const replaceToken = (t: Token, replacement: string): TextEdit => ({ start: t.start, end: end(t), replacement });

/** Indexes where the token texts follow `sequence` (a regular expression per token). */
function find(tokens: Token[], sequence: RegExp[]): number[] {
    const out: number[] = [];
    for (let i = 0; i + sequence.length <= tokens.length; i++) if (sequence.every((re, k) => re.test(tokens[i + k].text))) out.push(i);
    return out;
}

const word = (...names: string[]) => new RegExp(`^(?:${names.join('|')})$`);
const DOT = /^\.$/;
const PAREN = /^\($/;

/** Index of the bracket closing the one at `open`. */
function closing(tokens: Token[], open: number): number {
    let depth = 0;
    for (let k = open; k < tokens.length; k++) {
        if (OPEN.has(tokens[k].text)) depth++;
        else if (CLOSE.has(tokens[k].text) && --depth === 0) return k;
    }
    return tokens.length - 1;
}

/** The argument tokens of the call whose `(` is at `open`. */
const argsOf = (tokens: Token[], open: number) => tokens.slice(open + 1, closing(tokens, open));
const hasKeyword = (args: Token[], name: string, value: string) => find(args, [word(name), /^=$/, word(value)]).length > 0;

/** `module.function(` calls in a statement: the index of the `(` for each. */
function calls(s: Statement, module: RegExp, fn: RegExp): number[] {
    return find(s.tokens, [module, DOT, fn, PAREN]).filter(i => s.tokens[i - 1]?.text !== '.').map(i => i + 3);
}

/** Names assigned by a statement (before its first `=`), and the function it is in. */
function namesOf(s: Statement): string[] {
    const assign = s.tokens.findIndex(t => t.text === '=');
    const targets = assign > 0 ? s.tokens.slice(0, assign).filter(t => t.kind === 'id').map(t => t.text) : [];
    return s.owner ? [...targets, s.owner] : targets;
}

const literalBody = (t: Token) => t.text.replace(/^('''|"""|'|")/, '').replace(/('''|"""|'|")$/, '');
const isLiteral = (t: Token | undefined) => t?.kind === 'lit';

// ---------------------------------------------------------------- functions and names

const MUTABLE_CALLS = word('list', 'dict', 'set', 'bytearray', 'defaultdict', 'deque', 'OrderedDict', 'Counter');

/** The `=` of each parameter default in the parameter list from `open`, with the bracket ending its value when it is mutable. */
function mutableDefaults(tokens: Token[], open: number): Array<{ equals: number; last: number }> {
    const out: Array<{ equals: number; last: number }> = [];
    let depth = 0;
    for (let k = open; k < closing(tokens, open); k++) {
        depth += OPEN.has(tokens[k].text) ? 1 : CLOSE.has(tokens[k].text) ? -1 : 0;
        const value = tokens[k + 1]?.text ?? '';
        if (depth !== 1 || tokens[k].text !== '=') continue;
        if (value === '[' || value === '{') out.push({ equals: k, last: closing(tokens, k + 1) });
        else if (MUTABLE_CALLS.test(value) && tokens[k + 2]?.text === '(') out.push({ equals: k, last: closing(tokens, k + 2) });
    }
    return out;
}

function mutableDefault(s: Statement, _i: number, ctx: Ctx): void {
    const def = s.tokens.findIndex(t => t.text === 'def');
    const open = s.tokens.findIndex((t, k) => k > def && t.text === '(');
    if (def < 0 || def > 1 || open < 0) return;
    for (const { equals, last } of mutableDefaults(s.tokens, open)) {
        const code = `${s.tokens[equals - 1].text}=${ctx.text.slice(s.tokens[equals + 1].start, end(s.tokens[last]))}`;
        report(ctx, 'mutable-default-argument', s, { line: s.tokens[equals].line, code: shorten(code) });
    }
}

/** Built-in types and aggregates, whose obvious use nearby breaks once the name is taken (not every built-in: next, filter or id are fine names). */
const BUILTINS = new Set('list dict set tuple str int float bool bytes len sum min max abs all any sorted'.split(' '));

/** Names a statement binds: assignment targets, for-loop variables, parameters, function names. */
function boundNames(s: Statement): Token[] {
    const t = s.tokens;
    const header = headerOf(t);
    if (header?.kind === 'function') {
        const params = t.filter((x, k) => x.kind === 'id' && /^[(,*]$|^\*\*$/.test(t[k - 1]?.text ?? '') && /^[,)=:]$/.test(t[k + 1]?.text ?? '') && k > t.findIndex(y => y.text === '('));
        return s.scope === 'class' ? params : [t[t.findIndex(x => x.text === 'def') + 1], ...params];
    }
    if (t[0].text === 'for') return t.slice(1, t.findIndex(x => x.text === 'in')).filter(x => x.kind === 'id');
    if (s.scope !== 'class' && t[0].kind === 'id' && (t[1]?.text === '=' || (t[1]?.text === ':' && t.some(x => x.text === '=')))) return [t[0]];
    return [];
}

function builtinShadowing(s: Statement, _i: number, ctx: Ctx): void {
    for (const name of boundNames(s)) if (name && BUILTINS.has(name.text)) report(ctx, 'builtin-shadowing', s, { line: name.line, code: name.text });
}

// ---------------------------------------------------------------- comparisons

/** Comparisons in ORM queries (Model.x == None) build SQL: == is meant there. */
const inQuery = (s: Statement) => find(s.tokens, [DOT, word('filter', 'filter_by', 'where', 'having', 'exclude', 'query')]).length > 0;

function comparisons(s: Statement, _i: number, ctx: Ctx): void {
    s.tokens.forEach((t, k) => {
        if (t.text === 'is') literalIdentity(s, k, ctx);
        if ((t.text === '==' || t.text === '!=') && !inQuery(s)) singletonEquality(s, k, ctx);
        if (['==', '!=', '<', '>', '<=', '>='].includes(t.text)) nanComparison(s, k, ctx);
    });
}

function literalIdentity(s: Statement, k: number, ctx: Ctx): void {
    const negated = s.tokens[k + 1]?.text === 'not';
    const right = s.tokens[k + (negated ? 2 : 1)];
    if (!isLiteral(right) && !isLiteral(s.tokens[k - 1])) return;
    const edit = { start: s.tokens[k].start, end: end(s.tokens[k + (negated ? 1 : 0)]), replacement: negated ? '!=' : '==' };
    report(ctx, 'literal-identity-comparison', s, { line: s.tokens[k].line, edit });
}

function singletonEquality(s: Statement, k: number, ctx: Ctx): void {
    const other = [s.tokens[k - 1], s.tokens[k + 1]].find(t => t && ['None', 'True', 'False'].includes(t.text));
    if (!other) return;
    const op = s.tokens[k];
    if (other.text === 'None') report(ctx, 'none-equality', s, { line: op.line, edit: replaceToken(op, op.text === '==' ? 'is' : 'is not') });
    else report(ctx, 'boolean-equality', s, { line: op.line });
}

const NAN = [
    [word('math', 'np', 'numpy'), DOT, /^nan$/],
    [/^float$/, PAREN, /^['"]nan['"]$/i, /^\)$/]
];

function nanComparison(s: Statement, k: number, ctx: Ctx): void {
    const right = NAN.some(seq => seq.every((re, j) => re.test(s.tokens[k + 1 + j]?.text ?? '')));
    const left = NAN.some(seq => seq.every((re, j) => re.test(s.tokens[k - seq.length + j]?.text ?? '')));
    if (right || left) report(ctx, 'nan-comparison', s, { line: s.tokens[k].line });
}

function selfAssignment(s: Statement, _i: number, ctx: Ctx): void {
    const t = s.tokens;
    const assign = t.findIndex(x => x.text === '=');
    const lhs = t.slice(0, assign).map(x => x.text);
    const rhs = t.slice(assign + 1).map(x => x.text);
    if (assign < 1 || lhs.join('') !== rhs.join('') || !t.slice(0, assign).every(x => x.kind === 'id' || x.kind === 'kw' || x.text === '.')) return;
    // At module or class level, `X = X` copies a built-in or outer name into the namespace on purpose.
    if (assign === 1 && s.scope !== 'function') return;
    report(ctx, 'self-assignment', s, { edit: s.line === s.endLine && single(ctx, s) ? deleteLines(ctx.text, s.line, s.line) : undefined });
}

/** The statement is alone on its lines. */
const single = (ctx: Ctx, s: Statement) => ctx.statements.filter(o => o.line <= s.endLine && o.endLine >= s.line).length === 1;

// ---------------------------------------------------------------- errors and control flow

/** `except:` whose block does not re-raise (cleaning up and raising again is the accepted use). */
function bareExcept(s: Statement, i: number, ctx: Ctx): void {
    if (s.tokens[0].text !== 'except' || s.tokens[1]?.text !== ':') return;
    if ([s, ...blockOf(ctx, i)].some(b => b.tokens.some((t, k) => t.text === 'raise' && (k === 0 || b.tokens[k - 1].text === ':')))) return;
    report(ctx, 'bare-except', s, { code: 'except:', edit: replaceToken(s.tokens[0], 'except Exception') });
}

/** A return as the statement, or as the one-line body of a compound statement (`if done: return`). */
const returns = (s: Statement) => s.tokens.some((t, k) => t.text === 'return' && (k === 0 || s.tokens[k - 1].text === ':'));

function returnInFinally(s: Statement, i: number, ctx: Ctx): void {
    if (s.tokens[0].text !== 'finally') return;
    const exit = [s, ...blockOf(ctx, i)].find(returns);
    if (exit) report(ctx, 'return-in-finally', exit);
}

/** The statement uses the name: as a token, or inside an f-string's braces. */
const uses = (s: Statement, name: string) => s.tokens.some(t => t.text === name || (t.kind === 'lit' && new RegExp(`\\{[^}]*\\b${name}\\b`).test(t.text)));

/** `except E as e: raise Other(...)` without `from e`, and without e in it (Python then chains it as the context). */
function lostErrorCause(s: Statement, i: number, ctx: Ctx): void {
    const as = s.tokens.findIndex(t => t.text === 'as');
    if (s.tokens[0].text !== 'except' || as < 0) return;
    const name = s.tokens[as + 1]?.text ?? '';
    for (const b of blockOf(ctx, i)) {
        const t = b.tokens;
        if (t[0].text !== 'raise' || t[1]?.kind !== 'id' || !/^[A-Z]/.test(t[1].text) || t[1].text === 'SystemExit' || t.some(x => x.text === 'from') || uses(b, name)) continue;
        report(ctx, 'lost-error-cause', b, { edit: { start: end(t[t.length - 1]), end: end(t[t.length - 1]), replacement: ` from ${name}` } });
    }
}

const JUMPS = new Set(['return', 'raise', 'continue', 'break']);

function unreachable(s: Statement, i: number, ctx: Ctx): void {
    const next = ctx.statements[i + 1];
    if (!JUMPS.has(s.tokens[0].text) || !next || next.indent !== s.indent) return;
    let last = i + 1;
    while (ctx.statements[last + 1] && ctx.statements[last + 1].indent >= s.indent) last++;
    const endLine = ctx.statements[last].endLine;
    const edit = next.line > s.endLine ? deleteLines(ctx.text, next.line, endLine) : undefined;
    report(ctx, 'unreachable-code', next, { code: shorten(s.tokens.map(t => t.text).join(' ')), endLine, edit });
}

function assertOnTuple(s: Statement, _i: number, ctx: Ctx): void {
    const t = s.tokens;
    if (t[0].text !== 'assert' || t[1]?.text !== '(' || closing(t, 1) !== t.length - 1) return;
    let depth = 0;
    const comma = t.slice(1, -1).some(x => {
        depth += OPEN.has(x.text) ? 1 : CLOSE.has(x.text) ? -1 : 0;
        return depth === 1 && x.text === ',';
    });
    if (!comma) return;
    const close = t[t.length - 1];
    const edit = t[1].line === close.line ? { start: t[1].start, end: end(close), replacement: ctx.text.slice(end(t[1]), close.start) } : undefined;
    report(ctx, 'assert-on-tuple', s, { edit });
}

const DEBUGGERS = [[/^breakpoint$/, PAREN, /^\)$/], [word('pdb', 'ipdb', 'pudb'), DOT, /^set_trace$/, PAREN, /^\)$/]];

function debuggerCall(s: Statement, _i: number, ctx: Ctx): void {
    if (!DEBUGGERS.some(seq => seq.length === s.tokens.length && seq.every((re, k) => re.test(s.tokens[k].text)))) return;
    report(ctx, 'debugger-statement', s, { edit: single(ctx, s) ? deleteLines(ctx.text, s.line, s.endLine) : undefined });
}

/** f'…' with nothing to format (and not part of an implicit concatenation with one that has). */
function fstrings(s: Statement, _i: number, ctx: Ctx): void {
    s.tokens.forEach((t, k) => {
        const literal = s.tokens[k + 1];
        if (t.kind !== 'id' || !/^(?:[rR]?[fF]|[fF][rR])$/.test(t.text) || !isLiteral(literal) || literal.start !== end(t)) return;
        if (isLiteral(s.tokens[k - 1]) || isLiteral(s.tokens[k + 2]) || /^[rRbBuU]*[fF]?[rR]?$/.test(s.tokens[k + 2]?.text ?? '-')) return;
        if (literalBody(literal).replace(/\{\{|\}\}/g, '').includes('{')) return;
        report(ctx, 'fstring-without-placeholders', s, { line: t.line, code: shorten(t.text + literal.text), edit: replaceToken(t, t.text.replace(/[fF]/, '')) });
    });
}

// ---------------------------------------------------------------- APIs

function yamlLoad(s: Statement, _i: number, ctx: Ctx): void {
    for (const open of calls(s, /^yaml$/, word('load', 'load_all', 'unsafe_load', 'unsafe_load_all'))) {
        const args = argsOf(s.tokens, open);
        if (args.some(t => /Safe|BaseLoader/.test(t.text))) continue;
        const fn = s.tokens[open - 1];
        const fixable = !fn.text.startsWith('unsafe') && !args.some(t => t.text === 'Loader');
        report(ctx, 'unsafe-yaml-load', s, { line: fn.line, edit: fixable ? replaceToken(fn, `safe_${fn.text}`) : undefined });
    }
}

const DESERIALIZERS: Array<[RegExp, RegExp]> = [
    [word('pickle', 'cPickle', '_pickle', 'dill', 'cloudpickle'), word('load', 'loads', 'Unpickler')],
    [/^marshal$/, word('load', 'loads')],
    [/^shelve$/, /^open$/],
    [/^jsonpickle$/, /^decode$/]
];

function apiCalls(s: Statement, _i: number, ctx: Ctx): void {
    const at = (open: number) => ({ line: s.tokens[open].line });
    for (const [module, fn] of DESERIALIZERS) for (const open of calls(s, module, fn)) report(ctx, 'unsafe-deserialization', s, at(open));
    for (const open of calls(s, /^subprocess$/, word('run', 'call', 'Popen', 'check_output', 'check_call'))) if (hasKeyword(argsOf(s.tokens, open), 'shell', 'True')) report(ctx, 'subprocess-shell', s, at(open));
    const bareMktemp = /from\s+tempfile\s+import[^\n]*\bmktemp\b/.test(ctx.text) ? find(s.tokens, [/^mktemp$/, PAREN]).filter(k => s.tokens[k - 1]?.text !== '.') : [];
    for (const open of [...calls(s, /^tempfile$/, /^mktemp$/), ...bareMktemp]) report(ctx, 'insecure-temp-file', s, at(open));
    for (const k of find(s.tokens, [/^datetime$/, DOT, word('utcnow', 'utcfromtimestamp'), PAREN])) report(ctx, 'naive-utc-datetime', s, at(k));
}

function tlsDisabled(s: Statement, _i: number, ctx: Ctx): void {
    const t = s.tokens;
    const verify = find(t, [/^verify$/, /^=$/, /^False$/]).filter(k => /^[(,]$/.test(t[k - 1]?.text ?? ''));
    const hostname = find(t, [DOT, /^check_hostname$/, /^=$/, /^False$/]);
    const unverified = find(t, [/^ssl$/, DOT, word('_create_unverified_context', 'CERT_NONE')]);
    for (const k of [...verify, ...hostname, ...unverified]) report(ctx, 'tls-verification-disabled', s, { line: t[k].line });
}

const RANDOM_FUNCTIONS = word('random', 'randint', 'randrange', 'choice', 'choices', 'sample', 'getrandbits', 'uniform', 'randbytes');

function weakSecrets(s: Statement, _i: number, ctx: Ctx): void {
    const names = namesOf(s);
    if (names.some(isSecretName)) for (const open of calls(s, /^random$/, RANDOM_FUNCTIONS)) report(ctx, 'insecure-random', s, { line: s.tokens[open].line });
    const passwordy = [...names, ...s.tokens.filter(t => t.kind === 'id').map(t => t.text)].some(isPasswordName);
    if (!passwordy) return;
    const direct = calls(s, /^hashlib$/, word('md5', 'sha1'));
    const named = calls(s, /^hashlib$/, /^new$/).filter(open => /^['"](md5|sha1)['"]$/i.test(s.tokens[open + 1]?.text ?? ''));
    for (const open of [...direct, ...named]) if (!argsOf(s.tokens, open).some(t => t.text === 'usedforsecurity')) report(ctx, 'weak-password-hash', s, { line: s.tokens[open].line });
}

function redos(s: Statement, _i: number, ctx: Ctx): void {
    for (const open of calls(s, /^re$/, word('compile', 'match', 'search', 'fullmatch', 'findall', 'finditer', 'sub', 'subn', 'split'))) {
        const first = s.tokens[open + 1];
        const pattern = first?.kind === 'id' && /^[rRbB]{1,2}$/.test(first.text) ? s.tokens[open + 2] : first;
        if (isLiteral(pattern) && nestedQuantifier(literalBody(pattern))) report(ctx, 'redos-regex', s, { line: pattern.line });
    }
}

const CHECKS: Check[] = [
    mutableDefault,
    builtinShadowing,
    comparisons,
    selfAssignment,
    bareExcept,
    returnInFinally,
    lostErrorCause,
    unreachable,
    assertOnTuple,
    debuggerCall,
    fstrings,
    yamlLoad,
    apiCalls,
    tlsDisabled,
    weakSecrets,
    redos
];
