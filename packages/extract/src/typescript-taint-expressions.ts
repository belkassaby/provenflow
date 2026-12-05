/**
 * Expressions of the TypeScript/JavaScript taint analysis: what untrusted data each expression holds,
 * and the sinks it reaches on the way (calls, `new`, assignments of `innerHTML`). Statements, function
 * summaries and the findings are in typescript-taint.ts, which this evaluator calls back.
 */
import ts from 'typescript';
import type { TaintKind, TaintStepFact } from './ir.js';
import {
    ARGUMENT_METHODS,
    callSourceOf,
    canonicalName,
    CLEAN_PROPERTIES,
    cleansAll,
    HTML_PROPERTIES,
    MUTATING_METHODS,
    NON_STRING_METHODS,
    PROPAGATORS,
    sanitiserOf,
    sinkFor,
    sourceOf,
    type Callee,
    type CallInfo
} from './typescript-taint-specs.js';
import { concatenated, literalText, pathOf, requiredModule, sanitised, union, withStep, withTraits, type Env, type Flow, type Piece, type Value } from './typescript-taint-values.js';

/** The function being analysed: the subject of its findings, and its summary as it is built. */
export interface Scope {
    name: string;
    /** Sinks reached by the data of the function's parameters. */
    sinks: PendingSink[];
    returns: Value;
    /** The class of a method (`this.m()` calls its methods). */
    owner?: string;
}

/** A sink inside a function, reached by one of its parameters: reported where a caller passes untrusted data. */
export interface PendingSink {
    param: number;
    kind: TaintKind;
    sink: string;
    function: string;
    node: ts.Node;
    steps: TaintStepFact[];
}

/** What the evaluator needs from the analysis of the file. */
export interface TaintHost {
    imports: Map<string, string>;
    step(node: ts.Node, value: string): TaintStepFact;
    reach(flow: Flow, kind: TaintKind, sink: string, node: ts.Node, scope: Scope): void;
    /** A function expression passed as a value (a callback): analysed with the variables it sees. */
    inline(fn: ts.FunctionLikeDeclaration, env: Env, scope: Scope, name: string): void;
    isNamed(fn: ts.Node): boolean;
    /** The result of calling a function of the file (through its summary), or undefined for other callees. */
    callLocal(call: ts.CallExpression, args: Value[], scope: Scope): Value | undefined;
}

export class TaintExpressions {
    constructor(private readonly host: TaintHost) {}

    eval(e: ts.Expression, env: Env, scope: Scope): Value {
        const path = pathOf(e);
        if (path !== undefined) return this.evalPath(e, path, env, scope);
        if (ts.isCallExpression(e)) return this.evalCall(e, env, scope);
        if (ts.isNewExpression(e)) return this.evalNew(e, env, scope);
        if (ts.isBinaryExpression(e)) return this.evalBinary(e, env, scope);
        if (isWrapper(e)) return this.eval(e.expression, env, scope);
        return this.evalLiteral(e, env, scope);
    }

    /** Templates, conditionals, object and array literals, functions; other expressions only for their sinks. */
    private evalLiteral(e: ts.Expression, env: Env, scope: Scope): Value {
        if (ts.isTemplateExpression(e)) return concatenated([{ literal: e.head.text, value: [] }, ...e.templateSpans.flatMap(s => [{ value: this.eval(s.expression, env, scope) }, { literal: s.literal.text, value: [] }])], literalText(e));
        if (ts.isConditionalExpression(e)) return this.evalConditional(e, env, scope);
        if (ts.isObjectLiteralExpression(e)) return withTraits(this.evalObject(e, env, scope), { str: false });
        if (ts.isArrayLiteralExpression(e)) return union(...e.elements.map(x => this.eval(x, env, scope)));
        if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return this.evalFunction(e, env, scope, `${scope.name} callback`);
        ts.forEachChild(e, c => void (ts.isExpression(c) && this.eval(c, env, scope)));
        return [];
    }

    private evalConditional(e: ts.ConditionalExpression, env: Env, scope: Scope): Value {
        this.eval(e.condition, env, scope);
        return union(this.eval(e.whenTrue, env, scope), this.eval(e.whenFalse, env, scope));
    }

    private evalFunction(fn: ts.ArrowFunction | ts.FunctionExpression, env: Env, scope: Scope, name: string): Value {
        if (!this.host.isNamed(fn)) this.host.inline(fn, env, scope, name);
        return [];
    }

    private evalPath(e: ts.Expression, path: string, env: Env, scope: Scope): Value {
        const known = env.get(path);
        if (known) return known;
        const source = sourceOf(path);
        if (source) return [{ origin: source, steps: [this.host.step(e, path)], clean: [], str: path !== source }];
        if (ts.isElementAccessExpression(e)) this.eval(e.argumentExpression, env, scope);
        if (!ts.isPropertyAccessExpression(e) && !ts.isElementAccessExpression(e)) return [];
        if (ts.isPropertyAccessExpression(e) && CLEAN_PROPERTIES.test(e.name.text)) return [];
        return withTraits(this.eval(e.expression, env, scope), { str: true });
    }

    private evalBinary(e: ts.BinaryExpression, env: Env, scope: Scope): Value {
        const op = e.operatorToken.kind;
        if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) return this.assign(e, env, scope);
        const left = this.eval(e.left, env, scope);
        const right = this.eval(e.right, env, scope);
        if (op === ts.SyntaxKind.PlusToken) return concatenated([piece(e.left, left), piece(e.right, right)], literalText(e));
        if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.AmpersandAmpersandToken) return union(left, right);
        return op === ts.SyntaxKind.CommaToken ? right : [];
    }

    private assign(e: ts.BinaryExpression, env: Env, scope: Scope): Value {
        const right = this.eval(e.right, env, scope);
        const op = e.operatorToken.kind;
        let value: Value = right;
        if (op === ts.SyntaxKind.PlusEqualsToken) value = concatenated([{ value: this.eval(e.left, env, scope) }, piece(e.right, right)], literalText(e.right));
        else if (op === ts.SyntaxKind.BarBarEqualsToken || op === ts.SyntaxKind.QuestionQuestionEqualsToken) value = union(this.eval(e.left, env, scope), right);
        else if (op !== ts.SyntaxKind.EqualsToken) value = [];
        this.store(e.left, value, env, scope);
        return value;
    }

    /** An assignment: the variable or member path holds the value from now on (and an object holds what its members hold). */
    store(target: ts.Expression, value: Value, env: Env, scope: Scope): void {
        if (ts.isObjectLiteralExpression(target) || ts.isArrayLiteralExpression(target)) {
            for (const name of assignedNames(target)) env.set(name, withTraits(value, { str: true }));
            return;
        }
        const path = pathOf(target);
        if (path === undefined) return;
        env.set(path, withStep(value, this.host.step(target, path)));
        if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) return;
        if (ts.isPropertyAccessExpression(target) && HTML_PROPERTIES.test(target.name.text)) for (const flow of value) this.host.reach(flow, 'xss', target.name.text, target, scope);
        const base = pathOf(target.expression);
        if (base !== undefined && value.length) env.set(base, union(env.get(base) ?? [], withTraits(value, { str: false })));
    }

    private evalObject(e: ts.ObjectLiteralExpression, env: Env, scope: Scope): Value {
        const values: Value[] = [];
        for (const p of e.properties) {
            if (ts.isPropertyAssignment(p)) values.push(this.eval(p.initializer, env, scope));
            else if (ts.isShorthandPropertyAssignment(p)) values.push(this.eval(p.name, env, scope));
            else if (ts.isSpreadAssignment(p)) values.push(this.eval(p.expression, env, scope));
            else if (ts.isMethodDeclaration(p)) this.host.inline(p, env, scope, `${scope.name} callback`);
        }
        return union(...values);
    }

    private evalCall(call: ts.CallExpression, env: Env, scope: Scope): Value {
        const callee = this.calleeOf(call.expression);
        const args = call.arguments.map(a => (ts.isArrowFunction(a) || ts.isFunctionExpression(a) ? this.evalFunction(a, env, scope, callbackName(call, callee, scope)) : this.eval(a, env, scope)));
        const receiver = ts.isPropertyAccessExpression(call.expression) ? this.eval(call.expression.expression, env, scope) : [];
        const source = callSourceOf(callee.name);
        if (source) return [{ origin: source, steps: [this.host.step(call, `${callee.name}()`)], clean: [], str: true }];
        this.checkSinks(call, callee, args, scope);
        const kinds = sanitiserOf(callee.name);
        if (kinds) return cleansAll(kinds) ? [] : sanitised(union(receiver, ...args), kinds);
        const local = this.host.callLocal(call, args, scope);
        if (local) return local;
        if (callee.method && MUTATING_METHODS.test(callee.method) && callee.receiver) this.mutate(callee.receiver, args, env);
        return propagated(callee, args, receiver);
    }

    private evalNew(e: ts.NewExpression, env: Env, scope: Scope): Value {
        const callee = this.calleeOf(e.expression);
        const args = (e.arguments ?? []).map(a => this.eval(a, env, scope));
        this.checkSinks(e, callee, args, scope);
        return PROPAGATORS.test(callee.name) ? withTraits(union(...args), { str: true }) : [];
    }

    private mutate(receiver: string, args: Value[], env: Env): void {
        const added = union(...args);
        if (added.length) env.set(receiver, union(env.get(receiver) ?? [], added));
    }

    private checkSinks(call: ts.CallExpression | ts.NewExpression, callee: Callee, args: Value[], scope: Scope): void {
        const spec = sinkFor(callee);
        if (!spec) return;
        const info: CallInfo = { receiver: callee.receiver, options: optionsOf(call) };
        if (spec.when && !spec.when(info)) return;
        const indexes = spec.args ?? args.map((_, i) => i);
        for (const i of indexes) for (const flow of args[i] ?? []) if (!spec.accept || spec.accept(flow, info)) this.host.reach(flow, spec.kind, callee.name, call, scope);
    }

    /** The canonical name of a callee: through the file's imports and requires. */
    calleeOf(e: ts.Expression): Callee {
        if (ts.isPropertyAccessExpression(e)) {
            const module = requiredModule(skipWrappers(e.expression));
            if (module) return { name: canonicalName(`${module}.${e.name.text}`), method: e.name.text, receiver: module, imported: true };
        }
        const path = pathOf(e);
        if (path === undefined) return ts.isPropertyAccessExpression(e) ? { name: `?.${e.name.text}`, method: e.name.text, imported: false } : { name: '', imported: false };
        const [head, ...rest] = path.split('.');
        const module = this.host.imports.get(head);
        const name = canonicalName(module ? [module, ...rest].join('.') : path);
        const dot = path.lastIndexOf('.');
        return { name, method: dot < 0 ? undefined : path.slice(dot + 1), receiver: dot < 0 ? undefined : path.slice(0, dot), imported: module !== undefined };
    }
}

function isWrapper(e: ts.Expression): e is ts.Expression & { expression: ts.Expression } {
    return ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSpreadElement(e);
}

function skipWrappers(e: ts.Expression): ts.Expression {
    return isWrapper(e) ? skipWrappers(e.expression) : e;
}

/** The variables a destructuring assignment (`({ a, b: c } = x)`, `[a, b] = x`) sets. */
function assignedNames(target: ts.Node): string[] {
    const names: string[] = [];
    target.forEachChild(function visit(n: ts.Node): void {
        if (ts.isIdentifier(n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) names.push(n.text);
        else n.forEachChild(visit);
    });
    return names;
}

function piece(e: ts.Expression, value: Value): Piece {
    return ts.isStringLiteralLike(e) ? { literal: e.text, value } : { value };
}

/** A call's result: functions that pass their arguments on, and methods of untrusted values (`s.trim()`, `s.split('/')`). */
function propagated(callee: Callee, args: Value[], receiver: Value): Value {
    if (PROPAGATORS.test(callee.name)) return withTraits(union(...args), { str: true });
    const method = callee.method;
    if (!method || NON_STRING_METHODS.test(method)) return [];
    const carried = ARGUMENT_METHODS.test(method) ? union(receiver, ...args) : receiver;
    return withTraits(carried, { str: true });
}

/** Keys of the object literals a call passes, with their literal values (`{ shell: true }` → shell: 'true'). */
function optionsOf(call: ts.CallExpression | ts.NewExpression): Map<string, string> {
    const options = new Map<string, string>();
    for (const arg of call.arguments ?? []) {
        if (!ts.isObjectLiteralExpression(arg)) continue;
        for (const p of arg.properties) if (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) options.set(p.name.text, ts.isPropertyAssignment(p) ? p.initializer.getText() : '');
    }
    return options;
}

/** `app.get('/run') callback`: the name of a function passed to a call. */
function callbackName(call: ts.CallExpression, callee: Callee, scope: Scope): string {
    const first = call.arguments[0];
    const route = first && ts.isStringLiteralLike(first) ? `('${first.text}')` : '';
    return callee.name && scope.name === '<module>' ? `${callee.name}${route} callback` : `${scope.name} callback`;
}
