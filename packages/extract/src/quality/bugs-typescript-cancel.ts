/**
 * commit-after-cancel: an async function that checks for cancellation (`signal.aborted`,
 * `signal.throwIfAborted()`, `token.isCancellationRequested`) shows that it can be cancelled while it
 * waits. A write after an `await` with no check since then still runs when the cancel came during
 * that wait: the cancelled run changes the state anyway. The steps are taken in the order of the
 * code (both branches of an `if` in turn), nested functions apart; writes in `catch` and `finally`,
 * and fields reset to a literal (`this.busy = false`), are cleanup and do not count.
 */
import ts from 'typescript';
import { bindingNames } from '../typescript-util.js';

const CANCEL_PROPERTY = /^(?:aborted|isCancellationRequested|cancelled|canceled)$/;
const CANCEL_CALL = /^(?:throwIfAborted|throwIfCancellationRequested)$/;
/** The name of a call that changes state: setRegions, commitSlices, store.add, list.push. */
const WRITE_CALL = /^(?:set|update|add|remove|delete|clear|commit|apply|replace|insert|patch|save|write|put|store|push|splice|assign|merge|upsert|emit|dispatch)(?=[A-Z_0-9]|$)/;

type Step = { kind: 'check' } | { kind: 'await'; node: ts.Node } | { kind: 'write'; node: ts.Node };

/** The first write after an `await` with no cancellation check since, in an async function that checks for cancellation. */
export function writeAfterCancel(fn: ts.FunctionLikeDeclaration): { write: ts.Node; after: ts.Node } | undefined {
    if (!fn.body || !fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return undefined;
    const steps = stepsOf(fn.body, localNames(fn.body));
    if (!steps.some(s => s.kind === 'check')) return undefined;
    let waited: ts.Node | undefined;
    for (const step of steps) {
        if (step.kind === 'check') waited = undefined;
        else if (step.kind === 'await') waited = step.node;
        else if (waited) return { write: step.node, after: waited };
    }
    return undefined;
}

/** The checks, awaits and writes of a function body, in the order of the code, nested functions left out. */
/** Where a statement runs: in the operation itself, or in the cleanup of a try (catch, finally). */
type Part = 'operation' | 'cleanup';

function stepsOf(body: ts.Node, locals: Set<string>): Step[] {
    const steps: Step[] = [];
    const visit = (n: ts.Node, part: Part): void => {
        if (isNestedFunction(n)) return;
        if (part === 'operation' && ts.isExpressionStatement(n) && isWrite(n.expression, locals)) steps.push({ kind: 'write', node: n });
        if (isCheck(n)) steps.push({ kind: 'check' });
        for (const [child, childPart] of childrenOf(n)) visit(child, part === 'cleanup' ? part : childPart);
        if (ts.isAwaitExpression(n) || (ts.isForOfStatement(n) && n.awaitModifier)) steps.push({ kind: 'await', node: n });
    };
    ts.forEachChild(body, c => visit(c, 'operation'));
    return steps;
}

/** The children of a node, each with the part it runs in (the catch and finally of a try are cleanup). */
function childrenOf(n: ts.Node): Array<[ts.Node, Part]> {
    const children: Array<[ts.Node, Part]> = [];
    if (ts.isTryStatement(n)) {
        children.push([n.tryBlock, 'operation']);
        for (const c of [n.catchClause, n.finallyBlock]) if (c) children.push([c, 'cleanup']);
        return children;
    }
    ts.forEachChild(n, c => {
        children.push([c, 'operation']);
    });
    return children;
}

function isNestedFunction(n: ts.Node): boolean {
    return ts.isFunctionLike(n) || ts.isClassLike(n);
}

function isCheck(n: ts.Node): boolean {
    if (ts.isPropertyAccessExpression(n)) return CANCEL_PROPERTY.test(n.name.text);
    return ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && CANCEL_CALL.test(n.expression.name.text);
}

/** A statement that changes state outside the function: a field or outer variable set, or a write call on one. */
function isWrite(e: ts.Expression, locals: Set<string>): boolean {
    const x = ts.isAwaitExpression(e) ? e.expression : e;
    if (ts.isBinaryExpression(x) && isAssignment(x.operatorToken.kind)) return !isLiteral(x.right) && !locals.has(rootName(x.left) ?? '');
    if (!ts.isCallExpression(x)) return false;
    const callee = x.expression;
    if (ts.isIdentifier(callee)) return WRITE_CALL.test(callee.text) && !locals.has(callee.text);
    return ts.isPropertyAccessExpression(callee) && WRITE_CALL.test(callee.name.text) && !locals.has(rootName(callee.expression) ?? '');
}

function isAssignment(op: ts.SyntaxKind): boolean {
    return op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment;
}

function isLiteral(e: ts.Expression): boolean {
    const k = e.kind;
    return ts.isLiteralExpression(e) || k === ts.SyntaxKind.TrueKeyword || k === ts.SyntaxKind.FalseKeyword || k === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === 'undefined');
}

/** `this` for this.a.b, `x` for x.a[0].f(): the variable a place hangs from. */
function rootName(e: ts.Expression): string | undefined {
    let r: ts.Expression = e;
    while (ts.isPropertyAccessExpression(r) || ts.isElementAccessExpression(r) || ts.isCallExpression(r) || ts.isParenthesizedExpression(r) || ts.isNonNullExpression(r)) r = r.expression;
    if (r.kind === ts.SyntaxKind.ThisKeyword) return 'this';
    return ts.isIdentifier(r) ? r.text : undefined;
}

/** The variables declared in the body (not the parameters): writes to them stay inside the run. */
function localNames(body: ts.Node): Set<string> {
    const names = new Set<string>();
    const visit = (n: ts.Node): void => {
        if (isNestedFunction(n)) return;
        if (ts.isVariableDeclaration(n)) for (const name of bindingNames(n.name)) names.add(name);
        ts.forEachChild(n, visit);
    };
    ts.forEachChild(body, visit);
    return names;
}
