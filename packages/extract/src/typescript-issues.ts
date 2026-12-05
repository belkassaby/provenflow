/**
 * Bug patterns that need the type checker, found by the TypeScript front end and reported by the
 * practice checks (quality/bugs.ts):
 *
 *  - floating-promise: a call returning a promise, used as a statement: neither awaited, returned,
 *    nor given a rejection handler, so its failure goes unseen;
 *  - for-in-array: for…in over an array, which walks its keys as strings (and inherited ones);
 *  - array-delete: delete on an array element, which leaves a hole and keeps the length;
 *  - numeric-sort-without-comparator: sort() of numbers, which compares them as strings.
 */
import ts from 'typescript';
import { skipParens } from './typescript-util.js';

export interface TypedIssue {
    rule: string;
    node: ts.Node;
}

export function typedIssue(node: ts.Node, checker: ts.TypeChecker): TypedIssue | undefined {
    if (ts.isExpressionStatement(node)) return floatingPromise(node, checker);
    if (ts.isForInStatement(node)) return isArray(checker, node.expression) ? { rule: 'for-in-array', node } : undefined;
    if (ts.isDeleteExpression(node)) return arrayDelete(node, checker);
    if (ts.isCallExpression(node)) return numericSort(node, checker);
    return undefined;
}

/** A promise-returning call as a statement, without `.catch(…)` or `.then(…, onRejected)`. */
function floatingPromise(statement: ts.ExpressionStatement, checker: ts.TypeChecker): TypedIssue | undefined {
    const call = skipParens(statement.expression);
    if (!ts.isCallExpression(call) || handlesRejection(call)) return undefined;
    return isPromiseLike(checker, checker.getTypeAtLocation(call)) ? { rule: 'floating-promise', node: statement } : undefined;
}

function handlesRejection(call: ts.CallExpression): boolean {
    if (!ts.isPropertyAccessExpression(call.expression)) return false;
    const method = call.expression.name.text;
    return method === 'catch' || (method === 'then' && call.arguments.length >= 2);
}

/** A type (or every member of a union but undefined) with a callable `then`. */
function isPromiseLike(checker: ts.TypeChecker, type: ts.Type): boolean {
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
    const members = (type.isUnion() ? type.types : [type]).filter(t => !(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Null)));
    return members.length > 0 && members.every(t => {
        const then = t.getProperty('then');
        return !!then && checker.getTypeOfSymbol(then).getCallSignatures().length > 0;
    });
}

function isArray(checker: ts.TypeChecker, expression: ts.Expression): boolean {
    const type = checker.getTypeAtLocation(expression);
    return checker.isArrayType(type) || checker.isTupleType(type);
}

function arrayDelete(node: ts.DeleteExpression, checker: ts.TypeChecker): TypedIssue | undefined {
    const target = skipParens(node.expression);
    return ts.isElementAccessExpression(target) && isArray(checker, target.expression) ? { rule: 'array-delete', node } : undefined;
}

/** `numbers.sort()` (or toSorted()) with no comparator, on an array of numbers or bigints. */
function numericSort(call: ts.CallExpression, checker: ts.TypeChecker): TypedIssue | undefined {
    if (call.arguments.length > 0 || !ts.isPropertyAccessExpression(call.expression)) return undefined;
    if (!['sort', 'toSorted'].includes(call.expression.name.text)) return undefined;
    const type = checker.getTypeAtLocation(call.expression.expression);
    if (!checker.isArrayType(type)) return undefined;
    const element = checker.getTypeArguments(type as ts.TypeReference)[0];
    return element && element.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike) ? { rule: 'numeric-sort-without-comparator', node: call } : undefined;
}
