/**
 * Epistemic uncertainty: what a diagram does not know. A state may leave an attribute `unknown`
 * (an unresolved call, reflection, an unanalysed dependency) instead of assuming a value. Its truth
 * is then the interval [0, 1]:
 *
 * - nuXmv lets the attribute take any value of its domain there, so a property that holds, holds
 *   whatever the unknown value is (lower bound 1: proved);
 * - a counterexample that passes a state with an unknown attribute may rest on a value the code
 *   never takes: the property is neither proved nor refuted (unknown), not false;
 * - properties and guards test the knowledge itself with is_known(a) and is_unknown(a), which
 *   nuXmv sees as the DEFINE `known__a`.
 *
 * Expressions are evaluated in Kleene's three-valued logic for the simulator: a comparison with an
 * unknown value is unknown, `FALSE & unknown` is FALSE and `TRUE | unknown` is TRUE.
 */
import { isBinaryExpression, isKnownPredicate, isUnaryExpression, type Expression, type KnownPredicate } from './generated/ast.js';
import { UNKNOWN, type DiagramModel, type StateDef } from './model.js';
import type { Trace, Verdict } from './nuxmv-output.js';

/** is_known(a) / is_unknown(a) in expression text. */
const PREDICATE = /\bis_(known|unknown)\s*\(\s*([A-Za-z_][\w$#]*)\s*\)/g;

/** The nuXmv DEFINE that holds when attribute `a` is known in the current state. */
export function knownDefine(attribute: string): string {
    return `known__${attribute}`;
}

/** Expression text with the knowledge predicates written as nuXmv DEFINEs. */
export function smvExpression(text: string): string {
    return text.replace(PREDICATE, (_, kind: string, attribute: string) => (kind === 'known' ? knownDefine(attribute) : `!${knownDefine(attribute)}`));
}

/** The attributes is_known / is_unknown test in these expressions. */
export function testedAttributes(texts: Array<string | undefined>): string[] {
    const names = new Set<string>();
    for (const text of texts) for (const m of (text ?? '').matchAll(PREDICATE)) names.add(m[2]);
    return [...names];
}

/** The attributes a state leaves unknown. */
export function unknownIn(state: StateDef | undefined): string[] {
    return Object.entries(state?.values ?? {})
        .filter(([, value]) => value === UNKNOWN)
        .map(([name]) => name);
}

/** Every expression of the diagram: guards, updates, fairness, specifications and policies. */
export function diagramExpressions(model: DiagramModel): string[] {
    return [
        ...model.transitions.flatMap(t => [t.guard, ...(t.updates ?? []).map(u => u.expression)]),
        ...model.fairness.map(f => f.expression),
        ...model.specs.map(s => s.expression),
        ...(model.policies ?? []).flatMap(p => [p.expression, p.unless, p.before])
    ].filter((x): x is string => !!x);
}

/** DEFINE lines for the attributes the diagram tests: known except in the states that leave them unknown. */
export function knownDefines(model: DiagramModel, indent = '    '): string[] {
    return testedAttributes(diagramExpressions(model)).map(attribute => {
        const states = model.states.filter(s => s.values[attribute] === UNKNOWN).map(s => s.name);
        const known = states.length === 0 ? 'TRUE' : `!(state in {${states.join(', ')}})`;
        return `${indent}${knownDefine(attribute)} := ${known};`;
    });
}

export interface EpistemicVerdict {
    verdict: Verdict;
    /** The first step of the counterexample in a state with unknown attributes. */
    unknownAt?: { step: number; state: string; attributes: string[] };
}

/**
 * The verdict once uncertainty is taken into account: a property refuted by a counterexample
 * that passes a state with an unknown attribute is unknown, since the run may need a value the
 * code never takes. A verdict of true stands (it held for every value), as does a counterexample
 * through known states only.
 */
export function epistemicVerdict(model: DiagramModel, verdict: Verdict, trace?: Trace): EpistemicVerdict {
    if (verdict !== 'false' || !trace) return { verdict };
    const byName = new Map(model.states.map(s => [s.name, s]));
    for (const [step, s] of trace.steps.entries()) {
        const attributes = unknownIn(byName.get(s.values['state'] ?? ''));
        if (attributes.length > 0) return { verdict: 'unknown', unknownAt: { step, state: s.values['state'], attributes } };
    }
    return { verdict };
}

// ------------------------------------------------------------------ three-valued evaluation

/** A truth interval [low, high]: [true, true] true, [false, false] false, [false, true] unknown. */
export interface Truth {
    low: boolean;
    high: boolean;
}

type Evaluate = (e: Expression) => unknown;

/** Whether a knowledge predicate holds on a valuation where unknown attributes have the value {@link UNKNOWN}. */
export function knownPredicate(e: KnownPredicate, valuation: Record<string, unknown>): boolean {
    const known = valuation[e.attribute.ref?.name ?? e.attribute.$refText] !== UNKNOWN;
    return e.operator === 'is_known' ? known : !known;
}

/**
 * The truth interval of a present-time expression in Kleene's logic. `evaluate` gives the value of
 * the other nodes (literals, names), {@link UNKNOWN} for an unknown attribute.
 */
export function truthInterval(e: Expression, evaluate: Evaluate, valuation: Record<string, unknown>): Truth {
    const v = kleene(e, evaluate, valuation);
    return v === UNKNOWN ? { low: false, high: true } : { low: v === true, high: v === true };
}

function kleene(e: Expression, evaluate: Evaluate, valuation: Record<string, unknown>): unknown {
    if (isKnownPredicate(e)) return knownPredicate(e, valuation);
    if (isUnaryExpression(e) && e.operator === '!') return not(kleene(e.operand, evaluate, valuation));
    if (!isBinaryExpression(e)) return evaluate(e);
    const a = kleene(e.left, evaluate, valuation);
    const b = kleene(e.right, evaluate, valuation);
    const connective = CONNECTIVES[e.operator];
    if (connective) return connective(a, b);
    return a === UNKNOWN || b === UNKNOWN ? UNKNOWN : evaluate(e);
}

function not(x: unknown): unknown {
    return x === UNKNOWN ? UNKNOWN : x !== true;
}

/** Kleene's strong connectives: a known operand decides when it can, otherwise unknown. */
function or(a: unknown, b: unknown): unknown {
    if (a === true || b === true) return true;
    return a === UNKNOWN || b === UNKNOWN ? UNKNOWN : false;
}

const CONNECTIVES: Record<string, (a: unknown, b: unknown) => unknown> = {
    '|': or,
    '&': (a, b) => not(or(not(a), not(b))),
    '->': (a, b) => or(not(a), b)
};
