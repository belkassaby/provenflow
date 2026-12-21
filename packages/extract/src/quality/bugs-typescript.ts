/**
 * Bug patterns of TypeScript and JavaScript found on the syntax tree of each file (no type checker:
 * typescript-issues.ts has the checks that need one). Each check looks at one kind of node.
 */
import ts from 'typescript';
import { writeAfterCancel } from './bugs-typescript-cancel.js';
import { aloneOnLines, deleteLines, isPasswordName, isSecretName, nestedQuantifier, shorten, type Bug, type TextEdit } from './bug.js';

export const TYPESCRIPT_FILES = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

interface Ctx {
    sf: ts.SourceFile;
    bugs: Bug[];
}

type Check = (node: ts.Node, ctx: Ctx) => void;

export function typescriptBugs(file: string, text: string): Bug[] {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const ctx: Ctx = { sf, bugs: [] };
    const visit = (node: ts.Node): void => {
        for (const check of CHECKS.get(node.kind) ?? []) check(node, ctx);
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return ctx.bugs;
}

const lineAt = (ctx: Ctx, pos: number) => ctx.sf.getLineAndCharacterOfPosition(pos).line + 1;

function report(ctx: Ctx, rule: string, node: ts.Node, more: Partial<Bug> = {}): void {
    ctx.bugs.push({ rule, line: lineAt(ctx, node.getStart(ctx.sf)), code: shorten(node.getText(ctx.sf)), ...more });
}

const replaceNode = (ctx: Ctx, node: ts.Node, replacement: string): TextEdit => ({ start: node.getStart(ctx.sf), end: node.end, replacement });
const flat = (node: ts.Node, ctx: Ctx) => node.getText(ctx.sf).replace(/\s+/g, '');

/** The code of a node as its tokens, so that layout and comments do not count but the text of strings does. */
function tokensOf(node: ts.Node, ctx: Ctx): string {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ctx.sf.languageVariant, node.getText(ctx.sf));
    const out: string[] = [];
    while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) out.push(scanner.getTokenText());
    return out.join('\u0001');
}
const calleeName = (call: ts.CallExpression | ts.NewExpression) => (ts.isIdentifier(call.expression) ? call.expression.text : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : undefined);
const isAsyncFunction = (node: ts.Node | undefined) => !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && !!node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);

/** An expression without side effects whose text names one place: x, this.a.b, a[0]. */
function isPlace(e: ts.Expression): boolean {
    if (ts.isIdentifier(e) || e.kind === ts.SyntaxKind.ThisKeyword) return true;
    if (ts.isPropertyAccessExpression(e)) return isPlace(e.expression);
    if (ts.isElementAccessExpression(e)) return ts.isLiteralExpression(e.argumentExpression) && isPlace(e.expression);
    return false;
}

// ---------------------------------------------------------------- comparisons

const K = ts.SyntaxKind;
const EQUALITY = new Set([K.EqualsEqualsToken, K.EqualsEqualsEqualsToken, K.ExclamationEqualsToken, K.ExclamationEqualsEqualsToken]);
const ORDERING = new Set([K.LessThanToken, K.GreaterThanToken, K.LessThanEqualsToken, K.GreaterThanEqualsToken]);
const NEGATED = new Set([K.ExclamationEqualsToken, K.ExclamationEqualsEqualsToken]);
const TYPEOF_RESULTS = new Set(['undefined', 'object', 'boolean', 'number', 'bigint', 'string', 'symbol', 'function']);

const isNaNValue = (e: ts.Expression) => (ts.isIdentifier(e) && e.text === 'NaN') || (ts.isPropertyAccessExpression(e) && e.getText() === 'Number.NaN');

/** The NaN test a comparison makes, as Number.isNaN(operand), with `not` ('!') when it holds for every number but NaN. */
function reportNaNTest(ctx: Ctx, rule: string, b: ts.BinaryExpression, operand: ts.Expression, not: '' | '!'): void {
    const edit = EQUALITY.has(b.operatorToken.kind) ? replaceNode(ctx, b, `${not}Number.isNaN(${operand.getText(ctx.sf)})`) : undefined;
    report(ctx, rule, b, { edit });
}

const isComparison = (b: ts.BinaryExpression) => EQUALITY.has(b.operatorToken.kind) || ORDERING.has(b.operatorToken.kind);

/** `x === NaN`: always false (true for !==), so the test meant is Number.isNaN(x) (negated for !==). */
function nanComparison(node: ts.Node, ctx: Ctx): void {
    const b = node as ts.BinaryExpression;
    const other = isNaNValue(b.right) ? b.left : isNaNValue(b.left) ? b.right : undefined;
    if (isComparison(b) && other) reportNaNTest(ctx, 'nan-comparison', b, other, NEGATED.has(b.operatorToken.kind) ? '!' : '');
}

/** `x !== x` is true exactly for NaN, as Number.isNaN(x) (which does not coerce either): the same test, said plainly. */
function selfComparison(node: ts.Node, ctx: Ctx): void {
    const b = node as ts.BinaryExpression;
    if (!isComparison(b) || isNaNValue(b.left) || !isPlace(b.left) || tokensOf(b.left, ctx) !== tokensOf(b.right, ctx)) return;
    reportNaNTest(ctx, 'self-comparison', b, b.left, NEGATED.has(b.operatorToken.kind) ? '' : '!');
}

function invalidTypeof(node: ts.Node, ctx: Ctx): void {
    const b = node as ts.BinaryExpression;
    if (!EQUALITY.has(b.operatorToken.kind)) return;
    const literal = ts.isTypeOfExpression(b.left) ? b.right : ts.isTypeOfExpression(b.right) ? b.left : undefined;
    if (literal && ts.isStringLiteralLike(literal) && !TYPEOF_RESULTS.has(literal.text)) report(ctx, 'invalid-typeof', b);
}

/** Literals that == coerces into something else: 0, '', '0', true, false, []. */
const isCoercedLiteral = (e: ts.Expression) =>
    (ts.isNumericLiteral(e) && e.text === '0') ||
    (ts.isStringLiteralLike(e) && (e.text === '' || e.text === '0')) ||
    e.kind === K.TrueKeyword ||
    e.kind === K.FalseKeyword ||
    (ts.isArrayLiteralExpression(e) && e.elements.length === 0);

function looseEquality(node: ts.Node, ctx: Ctx): void {
    const b = node as ts.BinaryExpression;
    const op = b.operatorToken.kind;
    if (op !== K.EqualsEqualsToken && op !== K.ExclamationEqualsToken) return;
    if (!isCoercedLiteral(b.left) && !isCoercedLiteral(b.right)) return;
    report(ctx, 'loose-equality', b, { edit: replaceNode(ctx, b.operatorToken, op === K.EqualsEqualsToken ? '===' : '!==') });
}

/** `!x instanceof T` and `!key in object`: the negation applies to the left operand. */
function negatedRelation(node: ts.Node, ctx: Ctx): void {
    const b = node as ts.BinaryExpression;
    if (b.operatorToken.kind !== K.InstanceOfKeyword && b.operatorToken.kind !== K.InKeyword) return;
    if (!ts.isPrefixUnaryExpression(b.left) || b.left.operator !== K.ExclamationToken) return;
    const replacement = `!(${b.left.operand.getText(ctx.sf)} ${b.operatorToken.getText(ctx.sf)} ${b.right.getText(ctx.sf)})`;
    report(ctx, 'negated-instanceof', b, { edit: replaceNode(ctx, b, replacement) });
}

function selfAssignment(node: ts.Node, ctx: Ctx): void {
    const b = node as ts.BinaryExpression;
    if (b.operatorToken.kind === K.EqualsToken && isPlace(b.left) && tokensOf(b.left, ctx) === tokensOf(b.right, ctx)) report(ctx, 'self-assignment', b);
}

const TLS_ENV = /^process\.env(?:\.NODE_TLS_REJECT_UNAUTHORIZED|\[['"]NODE_TLS_REJECT_UNAUTHORIZED['"]\])$/;

/** `process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'` and `{ rejectUnauthorized: false }`. */
function tlsDisabled(node: ts.Node, ctx: Ctx): void {
    if (ts.isBinaryExpression(node)) {
        const zero = (ts.isStringLiteralLike(node.right) || ts.isNumericLiteral(node.right)) && node.right.text === '0';
        if (node.operatorToken.kind === K.EqualsToken && zero && TLS_ENV.test(flat(node.left, ctx))) report(ctx, 'tls-verification-disabled', node);
    } else if (ts.isPropertyAssignment(node) && node.name.getText(ctx.sf).replace(/['"]/g, '') === 'rejectUnauthorized' && node.initializer.kind === K.FalseKeyword) {
        report(ctx, 'tls-verification-disabled', node);
    }
}

// ---------------------------------------------------------------- control flow

function conditionOf(node: ts.Node): ts.Expression | undefined {
    if (ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) return node.expression;
    if (ts.isForStatement(node)) return node.condition;
    if (ts.isConditionalExpression(node)) return node.condition;
    return undefined;
}

/** `if (a = b)`: an assignment as the whole condition (a second pair of parentheses says it is meant). */
function assignmentInCondition(node: ts.Node, ctx: Ctx): void {
    const condition = conditionOf(node);
    if (condition && ts.isBinaryExpression(condition) && condition.operatorToken.kind === K.EqualsToken) report(ctx, 'assignment-in-condition', condition);
}

function identicalBranches(node: ts.Node, ctx: Ctx): void {
    const [a, b] = ts.isIfStatement(node) ? [node.thenStatement, node.elseStatement] : ts.isConditionalExpression(node) ? [node.whenTrue, node.whenFalse] : [];
    if (!a || !b || (ts.isBlock(a) && a.statements.length === 0)) return;
    if (tokensOf(a, ctx) === tokensOf(b, ctx)) report(ctx, 'identical-branches', node, { code: shorten(node.getText(ctx.sf).split(/[{?]/)[0]) });
}

/** Whether control never goes past a statement: return, throw, break, continue, or branches that all do. */
function terminates(s: ts.Statement): boolean {
    if (ts.isReturnStatement(s) || ts.isThrowStatement(s) || ts.isBreakStatement(s) || ts.isContinueStatement(s)) return true;
    if (ts.isBlock(s)) return s.statements.some(terminates);
    if (ts.isIfStatement(s)) return !!s.elseStatement && terminates(s.thenStatement) && terminates(s.elseStatement);
    if (ts.isLabeledStatement(s)) return terminates(s.statement);
    if (ts.isTryStatement(s)) return tryTerminates(s);
    if (ts.isSwitchStatement(s)) return switchTerminates(s);
    return ts.isExpressionStatement(s) && /^process\.exit\(/.test(s.expression.getText());
}

/** A switch with a default whose every case leaves the enclosing code (return or throw: a break only leaves the switch). */
function switchTerminates(s: ts.SwitchStatement): boolean {
    const clauses = s.caseBlock.clauses;
    if (!clauses.some(ts.isDefaultClause) || clauses[clauses.length - 1].statements.length === 0) return false;
    return clauses.every(c => c.statements.length === 0 || (c.statements.some(terminates) && !c.statements.some(breaksOut)));
}

/** A break (without label) that leaves the statement's enclosing switch: not one inside a nested loop or switch. */
function breaksOut(s: ts.Node): boolean {
    if (ts.isBreakStatement(s)) return !s.label;
    if (ts.isIterationStatement(s, false) || ts.isSwitchStatement(s) || ts.isFunctionLike(s)) return false;
    return !!ts.forEachChild(s, c => breaksOut(c) || undefined);
}

/** A try statement whose finally block leaves, or whose try block and handler both do. */
function tryTerminates(s: ts.TryStatement): boolean {
    if (s.finallyBlock && terminates(s.finallyBlock)) return true;
    return terminates(s.tryBlock) && (!s.catchClause || terminates(s.catchClause.block));
}

/** Declarations hoisted to the top of their scope: placed after a return, they still take effect. */
const isHoisted = (s: ts.Statement) =>
    ts.isFunctionDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isEmptyStatement(s) || (ts.isVariableStatement(s) && !(s.declarationList.flags & ts.NodeFlags.BlockScoped) && s.declarationList.declarations.every(d => !d.initializer));

function unreachableCode(node: ts.Node, ctx: Ctx): void {
    const statements = (node as ts.Block | ts.CaseClause | ts.DefaultClause | ts.ModuleBlock).statements;
    const jump = statements.findIndex(terminates);
    if (jump < 0) return;
    const after = statements.slice(jump + 1);
    const dead = after.filter(s => !isHoisted(s));
    // A lone break after a return or throw in a case is a defensive habit, not lost code.
    if (dead.length === 0 || (ts.isCaseOrDefaultClause(node) && dead.every(ts.isBreakStatement))) return;
    const start = dead[0].getStart(ctx.sf);
    const end = after[after.length - 1].end;
    const deletable = dead.length === after.length && aloneOnLines(ctx.sf.text, start, end);
    report(ctx, 'unreachable-code', dead[0], {
        code: shorten(statements[jump].getText(ctx.sf)),
        line: lineAt(ctx, start),
        endLine: lineAt(ctx, end),
        edit: deletable ? deleteLines(ctx.sf.text, lineAt(ctx, start), lineAt(ctx, end)) : undefined
    });
}

const FALLS_THROUGH = /falls?[\s-]*through|fallthrough|no break/i;

function switchCases(node: ts.Node, ctx: Ctx): void {
    const clauses = (node as ts.CaseBlock).clauses;
    const seen = new Set<string>();
    clauses.forEach((clause, i) => {
        if (ts.isCaseClause(clause)) {
            const key = tokensOf(clause.expression, ctx);
            if (seen.has(key)) report(ctx, 'duplicate-case', clause.expression, { code: `case ${shorten(clause.expression.getText(ctx.sf))}` });
            seen.add(key);
        }
        const next = clauses[i + 1];
        const last = clause.statements[clause.statements.length - 1];
        if (!next || !last || terminates(last) || (ts.isBlock(last) && last.statements.length === 0)) return;
        if (!FALLS_THROUGH.test(ctx.sf.text.slice(innerEnd(last), next.getStart(ctx.sf)))) report(ctx, 'switch-fall-through', clause, { code: shorten(clause.getText(ctx.sf).split('\n')[0]) });
    });
}

/** Where the last statement inside a statement ends: a comment after it, even inside the closing brace of a block, belongs to the case. */
function innerEnd(s: ts.Statement): number {
    if (!ts.isBlock(s)) return s.end;
    const last = s.statements[s.statements.length - 1];
    return last ? innerEnd(last) : s.getStart() + 1;
}

function propertyKey(name: ts.PropertyName): string | undefined {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name)) return name.text;
    if (ts.isNumericLiteral(name)) return String(Number(name.text));
    return undefined;
}

function duplicateKeys(node: ts.Node, ctx: Ctx): void {
    const seen = new Set<string>();
    for (const p of (node as ts.ObjectLiteralExpression).properties) {
        if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p) && !ts.isMethodDeclaration(p)) continue;
        const key = propertyKey(p.name);
        if (key === undefined) continue;
        if (seen.has(key)) report(ctx, 'duplicate-key', p, { code: `'${key}'` });
        seen.add(key);
    }
}

// ---------------------------------------------------------------- errors

/** Nodes under `root` (itself excluded), not inside nested functions. */
function bodyNodes(root: ts.Node): ts.Node[] {
    const out: ts.Node[] = [];
    const visit = (n: ts.Node): void => {
        out.push(n);
        if (!ts.isFunctionLike(n) && !ts.isClassLike(n)) ts.forEachChild(n, visit);
    };
    ts.forEachChild(root, visit);
    return out;
}

const BUILTIN_ERRORS = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError']);
const mentions = (node: ts.Node, name: string): boolean => (ts.isIdentifier(node) && node.text === name) || !!ts.forEachChild(node, c => mentions(c, name) || undefined);

/** The error a `throw new XError(…)` (or `throw Error(…)`) creates: not one a factory function returns. */
function thrownError(n: ts.Node): ts.NewExpression | ts.CallExpression | undefined {
    const created = ts.isThrowStatement(n) ? n.expression : undefined;
    const name = created && (ts.isNewExpression(created) || ts.isCallExpression(created)) ? calleeName(created) : undefined;
    if (!name) return undefined;
    if (ts.isNewExpression(created!)) return /(Error|Exception)$/.test(name) ? created : undefined;
    return BUILTIN_ERRORS.has(name) ? (created as ts.CallExpression) : undefined;
}

/** `catch (e) { throw new Error('failed') }`: the new error does not carry the caught one. */
function lostErrorCause(node: ts.Node, ctx: Ctx): void {
    const clause = node as ts.CatchClause;
    const name = clause.variableDeclaration && ts.isIdentifier(clause.variableDeclaration.name) ? clause.variableDeclaration.name.text : undefined;
    for (const n of bodyNodes(clause.block)) {
        const created = thrownError(n);
        const args = created?.arguments ?? [];
        if (!created || args.some(a => (name && mentions(a, name)) || /\bcause\b/.test(a.getText(ctx.sf)))) continue;
        const fixable = name && args.length === 1 && BUILTIN_ERRORS.has(calleeName(created)!);
        report(ctx, 'lost-error-cause', n, { edit: fixable ? { start: args[0].end, end: args[0].end, replacement: `, { cause: ${name} }` } : undefined });
    }
}

function returnInFinally(node: ts.Node, ctx: Ctx): void {
    const finallyBlock = (node as ts.TryStatement).finallyBlock;
    const exit = finallyBlock && bodyNodes(finallyBlock).find(ts.isReturnStatement);
    if (exit) report(ctx, 'return-in-finally', exit);
}

function debuggerStatement(node: ts.Node, ctx: Ctx): void {
    const start = node.getStart(ctx.sf);
    const line = lineAt(ctx, start);
    report(ctx, 'debugger-statement', node, { edit: aloneOnLines(ctx.sf.text, start, node.end) ? deleteLines(ctx.sf.text, line, line) : undefined });
}

// ---------------------------------------------------------------- APIs

function newExpression(node: ts.Node, ctx: Ctx): void {
    const call = node as ts.NewExpression;
    const name = ts.isIdentifier(call.expression) ? call.expression.text : undefined;
    const args = call.arguments ?? [];
    if (name === 'Buffer') {
        const factory = args.length === 1 && ts.isNumericLiteral(args[0]) ? 'Buffer.alloc' : 'Buffer.from';
        report(ctx, 'deprecated-buffer-constructor', call, { edit: { start: call.getStart(ctx.sf), end: call.expression.end, replacement: factory } });
    } else if (name === 'Promise' && isAsyncFunction(args[0])) report(ctx, 'async-promise-executor', call);
    else if (name === 'RegExp') regexConstructor(call, ctx);
}

function regexConstructor(call: ts.CallExpression | ts.NewExpression, ctx: Ctx): void {
    const pattern = call.arguments?.[0];
    if (pattern && ts.isStringLiteralLike(pattern) && nestedQuantifier(pattern.text)) report(ctx, 'redos-regex', call);
}

function regexLiteral(node: ts.Node, ctx: Ctx): void {
    const text = node.getText(ctx.sf);
    if (nestedQuantifier(text.slice(1, text.lastIndexOf('/')))) report(ctx, 'redos-regex', node);
}

const TIMERS = new Set(['setTimeout', 'setInterval', 'setImmediate']);
const GLOBALS = new Set(['window', 'globalThis', 'global', 'self']);
const WEAK_HASHES = new Set(['md5', 'md4', 'sha1', 'sha-1']);

function stringTimer(call: ts.CallExpression, ctx: Ctx): void {
    const receiver = ts.isPropertyAccessExpression(call.expression) ? call.expression.expression.getText(ctx.sf) : undefined;
    const code = call.arguments[0];
    if (!TIMERS.has(calleeName(call) ?? '') || (receiver !== undefined && !GLOBALS.has(receiver)) || !code) return;
    if (ts.isStringLiteralLike(code) || ts.isTemplateExpression(code)) report(ctx, 'string-timer', call);
}

/** `parseInt(x)`: reported; the radix 10 is added only where it cannot change the result (see decimalForParseInt). */
function parseIntRadix(call: ts.CallExpression, ctx: Ctx): void {
    const callee = call.expression.getText(ctx.sf);
    const [text] = call.arguments;
    if ((callee !== 'parseInt' && callee !== 'Number.parseInt') || call.arguments.length !== 1 || ts.isSpreadElement(text)) return;
    const edit = decimalForParseInt(text) ? { start: text.end, end: text.end, replacement: ', 10' } : undefined;
    report(ctx, 'parseint-without-radix', call, { edit });
}

/**
 * Whether parseInt reads the argument in base 10 without a radix, so that adding 10 keeps the result:
 * a number (its string is never 0x…), or a string whose known start, after spaces and a sign, is not
 * "0x" and decides it ("12" or "a" do; "0" or "" followed by an unknown part do not).
 */
function decimalForParseInt(node: ts.Expression): boolean {
    const e = skipParens(node);
    if (ts.isNumericLiteral(e)) return true;
    if (ts.isPrefixUnaryExpression(e) && (e.operator === ts.SyntaxKind.MinusToken || e.operator === ts.SyntaxKind.PlusToken)) return ts.isNumericLiteral(skipParens(e.operand));
    const start = knownStart(e);
    if (start === undefined) return false;
    const rest = start.text.replace(/^\s*[+-]?/, '');
    return !/^0[xX]/.test(rest) && (start.whole || rest.length >= 2 || (rest.length === 1 && rest !== '0'));
}

/** The known start of a string expression (a literal, a template's head, the left of a concatenation with a string), and whether it is the whole string. */
function knownStart(e: ts.Expression): { text: string; whole: boolean } | undefined {
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return { text: e.text, whole: true };
    if (ts.isTemplateExpression(e)) return { text: e.head.text, whole: false };
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = knownStart(skipParens(e.left));
        return left && { text: left.text, whole: false };
    }
    return undefined;
}

function skipParens(e: ts.Expression): ts.Expression {
    return ts.isParenthesizedExpression(e) ? skipParens(e.expression) : e;
}

/** The names a value is given on its way up to the enclosing function: variables, properties, assignment targets, the function. */
function namesAround(node: ts.Node, ctx: Ctx): string[] {
    const names: string[] = [];
    for (let n: ts.Node | undefined = node.parent; n && !ts.isSourceFile(n); n = n.parent) {
        if (ts.isVariableDeclaration(n) || ts.isPropertyAssignment(n) || ts.isPropertyDeclaration(n)) names.push(n.name.getText(ctx.sf));
        else if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken) names.push(n.left.getText(ctx.sf));
        if (ts.isFunctionLike(n)) {
            if (n.name) names.push(n.name.getText(ctx.sf));
            break;
        }
    }
    return names;
}

function weakPasswordHash(call: ts.CallExpression, ctx: Ctx): void {
    const algorithm = call.arguments[0];
    if (calleeName(call) !== 'createHash' || !algorithm || !ts.isStringLiteralLike(algorithm) || !WEAK_HASHES.has(algorithm.text.toLowerCase())) return;
    let statement: ts.Node = call;
    while (statement.parent && !ts.isBlock(statement.parent) && !ts.isSourceFile(statement.parent)) statement = statement.parent;
    const words = [...namesAround(call, ctx), ...(statement.getText(ctx.sf).match(/[A-Za-z_$][\w$]*/g) ?? [])];
    if (words.some(isPasswordName)) report(ctx, 'weak-password-hash', call);
}

function callExpression(node: ts.Node, ctx: Ctx): void {
    const call = node as ts.CallExpression;
    stringTimer(call, ctx);
    parseIntRadix(call, ctx);
    weakPasswordHash(call, ctx);
    if (calleeName(call) === 'forEach' && isAsyncFunction(call.arguments[0])) report(ctx, 'async-foreach', call);
    if (ts.isIdentifier(call.expression) && call.expression.text === 'RegExp') regexConstructor(call, ctx);
    if (call.expression.getText(ctx.sf) === 'Math.random' && namesAround(call, ctx).some(isSecretName)) report(ctx, 'insecure-random', call);
}

/** A write after an await with no cancellation check since, in an async function that checks for cancellation. */
function commitAfterCancel(node: ts.Node, ctx: Ctx): void {
    const found = writeAfterCancel(node as ts.FunctionLikeDeclaration);
    if (found) report(ctx, 'commit-after-cancel', found.write, { code: `${shorten(found.write.getText(ctx.sf))} (after the await at line ${lineAt(ctx, found.after.getStart(ctx.sf))})` });
}

const CHECKS = new Map<ts.SyntaxKind, Check[]>([
    [K.BinaryExpression, [nanComparison, selfComparison, invalidTypeof, looseEquality, negatedRelation, selfAssignment, tlsDisabled]],
    [K.PropertyAssignment, [tlsDisabled]],
    [K.IfStatement, [assignmentInCondition, identicalBranches]],
    [K.ConditionalExpression, [assignmentInCondition, identicalBranches]],
    [K.WhileStatement, [assignmentInCondition]],
    [K.DoStatement, [assignmentInCondition]],
    [K.ForStatement, [assignmentInCondition]],
    [K.Block, [unreachableCode]],
    [K.CaseClause, [unreachableCode]],
    [K.DefaultClause, [unreachableCode]],
    [K.ModuleBlock, [unreachableCode]],
    [K.CaseBlock, [switchCases]],
    [K.ObjectLiteralExpression, [duplicateKeys]],
    [K.CatchClause, [lostErrorCause]],
    [K.TryStatement, [returnInFinally]],
    [K.DebuggerStatement, [debuggerStatement]],
    [K.NewExpression, [newExpression]],
    [K.CallExpression, [callExpression]],
    [K.RegularExpressionLiteral, [regexLiteral]],
    [K.FunctionDeclaration, [commitAfterCancel]],
    [K.FunctionExpression, [commitAfterCancel]],
    [K.ArrowFunction, [commitAfterCancel]],
    [K.MethodDeclaration, [commitAfterCancel]]
]);
