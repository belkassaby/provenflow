/**
 * Checks of the epistemic and deontic parts of a diagram, for the validator: the labels of a state
 * (a value of the attribute's type, or `unknown`), the shape of a policy and the operators it may
 * use, and guards that read an attribute their source state leaves unknown.
 */
import { AstUtils, type AstNode } from 'langium';
import { isBooleanValue, isEnumType, isIntegerValue, isKnownPredicate, isNameReference, isRangeType, isUnknownValue, type Attribute, type AttributeValue, type Policy, type Transition } from './generated/ast.js';

const FUTURE = new Set(['G', 'F', 'X', 'U', 'V', 'AG', 'AF', 'AX', 'EG', 'EF', 'EX']);

/** Why a state's value does not fit its attribute (undefined when it does, or is `unknown`). */
export function labelProblem(attribute: Attribute, value: AttributeValue): string | undefined {
    return isUnknownValue(value) ? undefined : typeProblem(attribute.type, value, attribute.name);
}

/** Why a literal does not fit a type (undefined when it does); `name` says whose value it is in the message. */
export function typeProblem(type: Attribute['type'], value: AttributeValue, name?: string): string | undefined {
    const whose = (said: string, plain: string) => (name ? `'${name}' ${said}` : plain);
    if (type.$type === 'BooleanType') return isBooleanValue(value) ? undefined : whose('is boolean: expected TRUE or FALSE.', 'expected TRUE or FALSE.');
    if (isRangeType(type)) {
        if (!isIntegerValue(value)) return whose(`ranges over ${type.low}..${type.high}: expected an integer.`, `expected an integer in ${type.low}..${type.high}.`);
        return value.value < type.low || value.value > type.high ? `${value.value} is outside ${type.low}..${type.high}.` : undefined;
    }
    if (isEnumType(type)) {
        const allowed = type.values.map(v => v.name).join(', ');
        return value.$type === 'SymbolValue' && type.values.some(v => v.name === value.symbol) ? undefined : whose(`takes one of { ${allowed} }.`, `expected one of { ${allowed} }.`);
    }
    return undefined;
}

/** UNLESS belongs to FORBIDDEN and BEFORE to OBLIGATED. */
export function policyShapeProblems(policy: Policy): string[] {
    const problems: string[] = [];
    if (policy.unless && policy.kind !== 'FORBIDDEN') problems.push(`UNLESS goes with FORBIDDEN, not ${policy.kind}.`);
    if (policy.before && policy.kind !== 'OBLIGATED') problems.push(`BEFORE goes with OBLIGATED, not ${policy.kind}.`);
    return problems;
}

/**
 * A policy speaks of the present and the past, so it can be monitored at run time; PERMITTED p is
 * checked as EF p, where nuXmv accepts no past operator.
 */
export function policyOperatorProblem(kind: Policy['kind'], op: string | undefined): string | undefined {
    if (!op) return undefined;
    if (FUTURE.has(op) || op.endsWith('[..U..]')) return `A policy is a condition on the present and the past; '${op}' looks ahead (write a specification for that).`;
    if (kind === 'PERMITTED') return `PERMITTED p is checked as EF p, where nuXmv takes no past-time operator such as '${op}'.`;
    return undefined;
}

/**
 * A guard that reads an attribute its source state leaves unknown, without testing is_known(a) or
 * is_unknown(a): nuXmv takes the transition on an assumed value, which the code may never have.
 */
export function unknownGuardReads(transition: Transition): Array<{ node: AstNode; message: string }> {
    const source = transition.source.ref;
    if (!source || !transition.guard) return [];
    const unknown = new Set(source.assignments.filter(a => isUnknownValue(a.value)).map(a => a.attribute.ref?.name ?? a.attribute.$refText));
    if (unknown.size === 0) return [];
    const nodes = [transition.guard, ...AstUtils.streamAllContents(transition.guard)];
    const tested = new Set(nodes.filter(isKnownPredicate).map(p => p.attribute.ref?.name ?? p.attribute.$refText));
    const problems: Array<{ node: AstNode; message: string }> = [];
    for (const node of nodes) {
        if (!isNameReference(node) || !unknown.has(node.name) || tested.has(node.name)) continue;
        problems.push({ node, message: `The guard reads '${node.name}', which '${source.name}' leaves unknown: test is_known(${node.name}) first, or the transition is taken on a value the code may never have.` });
        tested.add(node.name);
    }
    return problems;
}
