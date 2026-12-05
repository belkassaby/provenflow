/**
 * The values of the TypeScript/JavaScript taint analysis: flows of untrusted data with the steps they
 * took, environments of variables, and the syntax the analysis reads directly (member paths, allow-list
 * checks, statements that leave a block, imports).
 */
import ts from 'typescript';
import type { TaintKind, TaintStepFact } from './ir.js';
import { canonicalModule, canonicalName, ORIGIN_FIXED, SQL_TEXT, type FlowTraits } from './typescript-taint-specs.js';
import { skipParens } from './typescript-util.js';

/** Untrusted data held by a value. */
export interface Flow extends FlowTraits {
    /** The source (`req.query`), or the index of a parameter of the function analysed (its summary). */
    origin: string | number;
    steps: TaintStepFact[];
    /** Kinds of sinks the data was sanitised for. */
    clean: TaintKind[];
}

/** The flows a value holds (none: the value is trusted). */
export type Value = Flow[];
/** Variables and member paths (`x`, `this.cmd`, `req.query.mode`) to their values. */
export type Env = Map<string, Value>;

const MAX_FLOWS = 3;
const MAX_STEPS = 16;

/** The flows of all values, one per origin. */
export function union(...values: Value[]): Value {
    const out: Flow[] = [];
    for (const value of values) for (const flow of value) if (out.length < MAX_FLOWS && !out.some(o => o.origin === flow.origin)) out.push(flow);
    return out;
}

/** A step added to the path (steps on the same line are merged: `req.query.cmd → cmd`). */
export function appendStep(steps: TaintStepFact[], step: TaintStepFact): TaintStepFact[] {
    const last = steps[steps.length - 1];
    if (last && last.loc.line === step.loc.line && last.loc.file === step.loc.file) {
        return [...steps.slice(0, -1), { ...last, value: last.value === step.value || last.value.endsWith(` → ${step.value}`) ? last.value : `${last.value} → ${step.value}` }];
    }
    const all = [...steps, step];
    return all.length > MAX_STEPS ? [all[0], ...all.slice(-(MAX_STEPS - 1))] : all;
}

export function joinSteps(first: TaintStepFact[], then: TaintStepFact[]): TaintStepFact[] {
    return then.reduce(appendStep, first);
}

export function withStep(value: Value, step: TaintStepFact): Value {
    return value.map(f => ({ ...f, steps: appendStep(f.steps, step) }));
}

export function withTraits(value: Value, traits: FlowTraits): Value {
    return value.map(f => ({ ...f, ...traits }));
}

export function sanitised(value: Value, kinds: TaintKind[]): Value {
    return value.map(f => ({ ...f, clean: [...new Set([...f.clean, ...kinds])] }));
}

/** A piece of a concatenation or template: literal text, or a value. */
export interface Piece {
    literal?: string;
    value: Value;
}

/** The value of a concatenation or template: a string, SQL when its text is, and whether its start fixes the origin of a URL. */
export function concatenated(pieces: Piece[], literalText: string): Value {
    const sql = SQL_TEXT.test(literalText);
    const pathOnly = fixedStart(pieces);
    return union(...pieces.map(p => p.value)).map(f => ({ ...f, str: true, sql: !!f.sql || sql, pathOnly }));
}

function fixedStart(pieces: Piece[]): boolean {
    for (const piece of pieces) {
        if (piece.literal === '') continue;
        if (piece.literal !== undefined) return ORIGIN_FIXED.test(piece.literal);
        // Code that is not untrusted (a base URL constant) fixes the start too.
        return piece.value.every(f => f.pathOnly);
    }
    return false;
}

/** The literal text of a concatenation or template (to tell SQL apart). */
export function literalText(e: ts.Node): string {
    if (ts.isStringLiteralLike(e) || ts.isTemplateLiteralToken(e)) return e.text;
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) return `${literalText(e.left)} ${literalText(e.right)}`;
    if (ts.isTemplateExpression(e)) return [e.head.text, ...e.templateSpans.map(s => s.literal.text)].join(' ');
    if (ts.isParenthesizedExpression(e)) return literalText(e.expression);
    return '';
}

/** What holds after any of the branches. */
export function mergeEnvs(branches: Env[]): Env {
    const merged: Env = new Map();
    for (const branch of branches) for (const [name, value] of branch) merged.set(name, union(merged.get(name) ?? [], value));
    return merged;
}

/** `a.b.c`, `this.x`, `a['b']`, `a[0]`: the member path an expression reads, if it is one. */
export function pathOf(e: ts.Node): string | undefined {
    if (ts.isIdentifier(e)) return e.text;
    if (e.kind === ts.SyntaxKind.ThisKeyword) return 'this';
    if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) return pathOf(e.expression);
    if (ts.isPropertyAccessExpression(e)) {
        const base = pathOf(e.expression);
        return base === undefined ? undefined : `${base}.${e.name.text}`;
    }
    if (!ts.isElementAccessExpression(e)) return undefined;
    const base = pathOf(e.expression);
    const index = e.argumentExpression;
    if (base === undefined) return undefined;
    if (ts.isStringLiteralLike(index)) return `${base}.${index.text}`;
    return `${base}[${ts.isNumericLiteral(index) ? index.text : '*'}]`;
}

/** A check that lets only known values through: `ALLOWED.includes(x)`, `/^\w+$/.test(x)`, `x === 'a' || x === 'b'`. */
export interface Guard {
    /** The member path checked. */
    name: string;
    /** The check holds when the condition is true (false: when it is false). */
    positive: boolean;
}

export function guardOf(condition: ts.Expression): Guard | undefined {
    const e = skipParens(condition);
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
        const inner = guardOf(e.operand);
        return inner && { ...inner, positive: !inner.positive };
    }
    if (ts.isCallExpression(e)) return membershipGuard(e);
    return ts.isBinaryExpression(e) ? comparisonGuard(e) : undefined;
}

function membershipGuard(call: ts.CallExpression): Guard | undefined {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee) || call.arguments.length !== 1 || !/^(includes|has|test)$/.test(callee.name.text)) return undefined;
    const name = pathOf(call.arguments[0]);
    return name === undefined ? undefined : { name, positive: true };
}

function comparisonGuard(b: ts.BinaryExpression): Guard | undefined {
    const op = b.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
        const left = guardOf(b.left);
        const right = guardOf(b.right);
        if (left && right && left.name === right.name && left.positive === right.positive) return left;
        // `a && b` holds both a and b; `a || b` fails only when both fail.
        const wanted = op === ts.SyntaxKind.AmpersandAmpersandToken;
        return [left, right].find(g => g?.positive === wanted);
    }
    const equal = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
    if (!equal && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken && op !== ts.SyntaxKind.ExclamationEqualsToken) return undefined;
    const isConstant = (x: ts.Expression) => ts.isStringLiteralLike(x) || ts.isNumericLiteral(x);
    const checked = isConstant(b.right) ? b.left : isConstant(b.left) ? b.right : undefined;
    const name = checked && pathOf(checked);
    return name === undefined ? undefined : { name, positive: equal };
}

/** The statement always leaves the block (return, throw, continue, break). */
export function terminates(s: ts.Statement | undefined): boolean {
    if (!s) return false;
    if (ts.isBlock(s)) return terminates(s.statements[s.statements.length - 1]);
    return ts.isReturnStatement(s) || ts.isThrowStatement(s) || ts.isContinueStatement(s) || ts.isBreakStatement(s);
}

/** Local names of a file bound to modules or their exports: `cp` → `child_process`, `exec` → `child_process.exec`. */
export function importsOf(sf: ts.SourceFile): Map<string, string> {
    const imports = new Map<string, string>();
    for (const s of sf.statements) {
        if (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier)) importClause(s, canonicalModule(s.moduleSpecifier.text), imports);
        else if (ts.isImportEqualsDeclaration(s) && ts.isExternalModuleReference(s.moduleReference) && ts.isStringLiteral(s.moduleReference.expression)) imports.set(s.name.text, canonicalModule(s.moduleReference.expression.text));
        else if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) requireBinding(d, imports);
    }
    return imports;
}

function importClause(s: ts.ImportDeclaration, module: string, imports: Map<string, string>): void {
    const clause = s.importClause;
    if (!clause) return;
    if (clause.name) imports.set(clause.name.text, module);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) imports.set(bindings.name.text, module);
    if (bindings && ts.isNamedImports(bindings)) for (const el of bindings.elements) imports.set(el.name.text, canonicalName(`${module}.${(el.propertyName ?? el.name).text}`));
}

/** `const cp = require('child_process')`, `const { exec } = require('child_process')`, `const run = promisify(exec)`. */
function requireBinding(d: ts.VariableDeclaration, imports: Map<string, string>): void {
    const init = d.initializer && skipParens(d.initializer);
    if (!init) return;
    const target = requiredName(init, imports);
    if (!target) return;
    if (ts.isIdentifier(d.name)) imports.set(d.name.text, target);
    else if (ts.isObjectBindingPattern(d.name)) for (const el of d.name.elements) requiredMember(el, target, imports);
}

function requiredMember(el: ts.BindingElement, target: string, imports: Map<string, string>): void {
    if (!ts.isIdentifier(el.name)) return;
    const property = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
    imports.set(el.name.text, canonicalName(`${target}.${property}`));
}

function requiredName(init: ts.Expression, imports: Map<string, string>): string | undefined {
    const module = requiredModule(init);
    if (module) return module;
    if (ts.isPropertyAccessExpression(init)) {
        const base = requiredModule(init.expression);
        return base ? canonicalName(`${base}.${init.name.text}`) : undefined;
    }
    const promisified = ts.isCallExpression(init) && /(^|\.)promisify$/.test(init.expression.getText()) ? init.arguments[0] : undefined;
    return promisified && ts.isIdentifier(promisified) ? imports.get(promisified.text) : undefined;
}

/** The module of `require('m')`. */
export function requiredModule(e: ts.Expression): string | undefined {
    if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression) || e.expression.text !== 'require') return undefined;
    const arg = e.arguments[0];
    return arg && ts.isStringLiteralLike(arg) ? canonicalModule(arg.text) : undefined;
}
