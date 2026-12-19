/**
 * Plain, serialisable description of a state transition diagram.
 *
 * This is the single source of truth shared by the text editor (Langium),
 * the graph editor (Cytoscape) and the nuXmv generator. It corresponds to the
 * data structure of the original JungToNusmv tool (stateIDList,
 * attribNameList, attribValuesList, graphTransition, stateAttribValue), but
 * keyed by name rather than by array index.
 */

export type AttributeType =
    | { kind: 'boolean' }
    | { kind: 'enum'; values: string[] }
    | { kind: 'range'; low: number; high: number };

export interface AttributeDef {
    name: string;
    type: AttributeType;
}

/** A data variable: bounded counter or flag, initialised once and updated by transitions. */
export interface VariableDef {
    name: string;
    type: AttributeType;
    /** Initial value in nuXmv syntax (TRUE/FALSE, an integer or an enum symbol). */
    initial: string;
}

export interface UpdateDef {
    variable: string;
    /** Expression in nuXmv syntax, evaluated in the source state. */
    expression: string;
}

export interface Position {
    x: number;
    y: number;
}

export interface StateDef {
    /** Identifier used in the nuXmv model (value of the `state` variable). */
    name: string;
    /** Optional human readable label shown on the diagram. */
    label?: string;
    initial: boolean;
    /**
     * attribute name -> value (`TRUE`/`FALSE`, an integer or an enum symbol), or {@link UNKNOWN}
     * when what the state holds is not known (an unresolved call, an unanalysed dependency).
     */
    values: Record<string, string>;
    position?: Position;
}

export interface TransitionDef {
    source: string;
    target: string;
    label?: string;
    /** Condition over attributes and variables under which the transition is enabled. */
    guard?: string;
    /** Variable updates performed by the transition (simultaneous assignment). */
    updates?: UpdateDef[];
    /** Probability, for the probabilistic (DTMC) analysis. */
    probability?: number;
}

export type SpecKind = 'LTLSPEC' | 'CTLSPEC' | 'INVARSPEC';
export type FairnessKind = 'FAIRNESS' | 'JUSTICE';

export interface SpecDef {
    kind: SpecKind;
    name?: string;
    expression: string;
}

/** Deontic policies: sugar over specifications (deontic.ts compiles them). */
export type PolicyKind = 'FORBIDDEN' | 'OBLIGATED' | 'PERMITTED';

export interface PolicyDef {
    kind: PolicyKind;
    name?: string;
    /** What is forbidden, obligated or permitted (present or past time). */
    expression: string;
    /** FORBIDDEN p UNLESS c: the condition (present or past time) under which p is allowed. */
    unless?: string;
    /** OBLIGATED p BEFORE q: the event p has to precede. */
    before?: string;
}

export interface FairnessDef {
    kind: FairnessKind;
    expression: string;
}

export interface DiagramModel {
    name?: string;
    attributes: AttributeDef[];
    variables: VariableDef[];
    states: StateDef[];
    transitions: TransitionDef[];
    fairness: FairnessDef[];
    specs: SpecDef[];
    /** Deontic policies (FORBIDDEN, OBLIGATED, PERMITTED), checked as specifications. */
    policies?: PolicyDef[];
}

/** The value of an attribute in a state where it is not known: [0, 1], neither assumed true nor false. */
export const UNKNOWN = 'unknown';

export function emptyDiagram(name = 'main'): DiagramModel {
    return { name, attributes: [], variables: [], states: [], transitions: [], fairness: [], specs: [] };
}

/** All values an attribute can take, in nuXmv syntax. */
export function attributeDomain(type: AttributeType): string[] {
    switch (type.kind) {
        case 'boolean':
            return ['TRUE', 'FALSE'];
        case 'enum':
            return [...type.values];
        case 'range': {
            const values: string[] = [];
            for (let i = type.low; i <= type.high; i++) values.push(String(i));
            return values;
        }
    }
}

export function attributeTypeToString(type: AttributeType): string {
    switch (type.kind) {
        case 'boolean':
            return 'boolean';
        case 'enum':
            return `{ ${type.values.join(', ')} }`;
        case 'range':
            return `${type.low}..${type.high}`;
    }
}

/** Returns the next free state name of the form `s<n>`. */
export function nextStateName(model: DiagramModel, prefix = 's'): string {
    const used = new Set(model.states.map(s => s.name));
    let i = 0;
    while (used.has(`${prefix}${i}`)) i++;
    return `${prefix}${i}`;
}

/** States without any outgoing transition. */
export function deadEndStates(model: DiagramModel): string[] {
    const withSuccessor = new Set(model.transitions.map(t => t.source));
    return model.states.filter(s => !withSuccessor.has(s.name)).map(s => s.name);
}

export function successors(model: DiagramModel, state: string): string[] {
    const result: string[] = [];
    for (const t of model.transitions) {
        if (t.source === state && !result.includes(t.target)) result.push(t.target);
    }
    return result;
}

/** True if the diagram uses data (variables, guards or updates), which changes the nuXmv encoding. */
export function hasData(model: DiagramModel): boolean {
    return model.variables.length > 0 || model.transitions.some(t => t.guard || (t.updates && t.updates.length > 0));
}
