/**
 * Deontic policies: what a machine is forbidden, obligated or permitted to do, written as the
 * specifications nuXmv checks and the runtime monitors watch.
 *
 *   FORBIDDEN p                INVARSPEC !(p)
 *   FORBIDDEN p UNLESS c       INVARSPEC (p -> c), or LTLSPEC G (p -> c) when c is past time
 *   OBLIGATED p                INVARSPEC p
 *   OBLIGATED p BEFORE q       LTLSPEC G (q -> Y (O p)): p held at a step strictly before q
 *   PERMITTED p                CTLSPEC EF p: some run reaches p
 *
 * The first four are safety properties over the present and the past, so they are monitorable: the
 * Python monitors check them on every step. PERMITTED is existential and is only model checked.
 */
import type { DiagramModel, PolicyDef, SpecDef } from './model.js';

/** Past-time operators of nuXmv (they need an LTLSPEC). */
const PAST = /(^|[^\w$#])(Y|Z|H|O|S|T)(?![\w$#])/;

/** The policy's name, as a specification name: its own, or `forbidden_2` for the second policy. */
export function policyName(policy: PolicyDef, index: number): string {
    return policy.name ?? `${policy.kind.toLowerCase()}_${index + 1}`;
}

/** The specification a policy compiles to. */
export function compilePolicy(policy: PolicyDef, index = 0): SpecDef {
    const name = policyName(policy, index);
    const p = `(${policy.expression})`;
    switch (policy.kind) {
        case 'FORBIDDEN': {
            if (policy.unless === undefined) return { kind: 'INVARSPEC', name, expression: `!${p}` };
            const body = `${p} -> (${policy.unless})`;
            return PAST.test(`${policy.expression} ${policy.unless}`) ? { kind: 'LTLSPEC', name, expression: `G (${body})` } : { kind: 'INVARSPEC', name, expression: body };
        }
        case 'OBLIGATED':
            if (policy.before === undefined) return PAST.test(policy.expression) ? { kind: 'LTLSPEC', name, expression: `G ${p}` } : { kind: 'INVARSPEC', name, expression: p };
            return { kind: 'LTLSPEC', name, expression: `G ((${policy.before}) -> Y (O ${p}))` };
        case 'PERMITTED':
            return { kind: 'CTLSPEC', name, expression: `EF ${p}` };
    }
}

/** Every specification the diagram is checked against: its own, then its policies compiled. */
export function modelSpecs(model: DiagramModel): SpecDef[] {
    return [...model.specs, ...(model.policies ?? []).map(compilePolicy)];
}

/** The policy text as written in a .pflow file. */
export function policyText(policy: PolicyDef): string {
    const name = policy.name ? ` NAME ${policy.name} :=` : '';
    const tail = policy.unless !== undefined ? ` UNLESS ${policy.unless}` : policy.before !== undefined ? ` BEFORE ${policy.before}` : '';
    return `${policy.kind}${name} ${policy.expression}${tail};`;
}
