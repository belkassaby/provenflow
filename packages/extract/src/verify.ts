/**
 * Verification of the extracted models: nuXmv when available (any engine
 * through the `Checker` callback), otherwise an explicit-state check of the
 * standard properties. Every false property becomes a finding whose
 * counterexample is replayed as code events with their locations; a property
 * whose counterexample needs what the analysis does not know (a state left
 * `unknown`) is unknown instead, and not reported.
 */
import { epistemicVerdict, generateSmv, unknownIn, matchResults, modelSpecs, type NuxmvOutput, type SpecDef, type Trace, type Verdict } from '@provenflow/language';
import type { CounterexampleStep, ExtractedModel, Finding, SpecOrigin } from './models.js';

/** Runs nuXmv on a model and returns its parsed output. */
export type Checker = (smv: string) => Promise<NuxmvOutput>;

export interface SpecVerdict {
    model: string;
    spec: string;
    expression: string;
    verdict: 'true' | 'false' | 'unknown';
    by: 'nuxmv' | 'explicit' | 'none';
    /**
     * Why a verdict is unknown although a checker ran: its counterexample passes a state whose value
     * the analysis does not know, or it held only on what the code may do, not on what it surely does.
     */
    unknownBecause?: string;
}

export interface VerificationResult {
    findings: Finding[];
    verdicts: SpecVerdict[];
    errors: string[];
}

type Traced = { verdict: Verdict; trace?: Trace };

/**
 * Three-valued: a property is true when it holds for every value the analysis does not know (and,
 * with a lower bound, on what the code surely does); false when a counterexample goes through
 * known states only; otherwise unknown, and not reported.
 */
export async function verifyModels(models: ExtractedModel[], checker?: Checker, onModel?: (model: ExtractedModel, index: number, total: number) => Promise<void>): Promise<VerificationResult> {
    const result: VerificationResult = { findings: [], verdicts: [], errors: [] };
    for (const [index, m] of models.entries()) {
        const specs = modelSpecs(m.model);
        if (specs.length === 0) continue;
        await onModel?.(m, index, models.length);
        const traces = checker ? await checkModel(m, specs, checker, result.errors) : undefined;
        const outcomes = specs.map((spec, i) => ({ spec, i, ...specOutcome(m, m.origins[spec.name ?? ''], traces?.[i], traces !== undefined) }));
        const verdicts = boundedVerdicts(m, outcomes.map(o => ({ model: m.id, spec: o.spec.name ?? `spec_${o.i + 1}`, expression: o.spec.expression, verdict: o.verdict, by: o.by, ...(o.unknownBecause ? { unknownBecause: o.unknownBecause } : {}) })));
        result.verdicts.push(...verdicts);
        for (const o of outcomes) {
            const origin = m.origins[o.spec.name ?? ''];
            if (o.verdict === 'false' && origin) result.findings.push(toFinding(m, o.spec.name ?? '', o.spec.expression, origin, o.by === 'nuxmv' ? 'nuxmv' : 'graph', o.steps));
        }
    }
    return result;
}

/** nuXmv's verdicts and traces for the model's properties; undefined when it could not check it. */
async function checkModel(m: ExtractedModel, specs: SpecDef[], checker: Checker, errors: string[]): Promise<Traced[] | undefined> {
    try {
        const output = await checker(generateSmv(m.model).text);
        if (output.errors.length > 0) {
            errors.push(`${m.id}: ${output.errors[0]}`);
            return undefined;
        }
        return matchResults(specs, output.results).map(r => ({ verdict: r?.verdict ?? 'unknown', trace: r?.trace }));
    } catch (error) {
        errors.push(`${m.id}: ${(error as Error).message}`);
        return undefined;
    }
}

interface Outcome {
    verdict: SpecVerdict['verdict'];
    by: SpecVerdict['by'];
    steps?: CounterexampleStep[];
    unknownBecause?: string;
}

/** One property's verdict: nuXmv's when it ran, else the explicit check; a counterexample through an unknown state makes it unknown. */
function specOutcome(m: ExtractedModel, origin: SpecOrigin | undefined, traced: Traced | undefined, checked: boolean): Outcome {
    if (checked) {
        const states = traced?.trace?.steps.map(s => s.values['state']).filter(Boolean) ?? [];
        return withKnowledge(m, { verdict: traced?.verdict ?? 'unknown', by: 'nuxmv' }, states);
    }
    if (!origin?.fallback) return { verdict: 'unknown', by: 'none' };
    const explicit = explicitCheck(m, origin);
    return withKnowledge(m, { verdict: explicit.holds ? 'true' : 'false', by: 'explicit' }, explicit.path ?? []);
}

function withKnowledge(m: ExtractedModel, outcome: Outcome, states: string[]): Outcome {
    if (outcome.verdict !== 'false') return outcome;
    const trace: Trace = { description: '', type: 'Counterexample', steps: states.map((state, i) => ({ id: String(i), values: { state }, changed: [] })) };
    const known = epistemicVerdict(m.model, 'false', trace);
    if (known.verdict === 'unknown' && known.unknownAt) {
        const at = m.values[known.unknownAt.state] ?? known.unknownAt.state;
        return { ...outcome, verdict: 'unknown', unknownBecause: `the counterexample goes through ${at}, where ${known.unknownAt.attributes.join(', ')} is not known` };
    }
    return { ...outcome, steps: states.length > 0 ? replay(m, states) : undefined };
}

/** Upper bounds are true only when their lower bound is; lower bounds are not reported themselves. */
function boundedVerdicts(m: ExtractedModel, verdicts: SpecVerdict[]): SpecVerdict[] {
    const bounds = m.lowerBounds ?? {};
    const lower = new Set(Object.values(bounds));
    return verdicts
        .filter(v => !lower.has(v.spec))
        .map(v => {
            const bound = verdicts.find(x => x.spec === bounds[v.spec]);
            if (!bound || v.verdict !== 'true' || bound.verdict === 'true') return v;
            if (bound.by === 'none' && reachedThroughKnown(m, m.origins[v.spec])) return v;
            return { ...v, verdict: 'unknown', unknownBecause: 'it holds only through states whose value is not known' };
        });
}

/** Without nuXmv, the lower bound of a reachability property: reached through states whose value is known. */
function reachedThroughKnown(m: ExtractedModel, origin: SpecOrigin | undefined): boolean {
    if (origin?.fallback !== 'reach') return false;
    const known = new Set(m.model.states.filter(s => unknownIn(s).length === 0).map(s => s.name));
    const succ = new Map<string, string[]>();
    for (const t of m.model.transitions) if (known.has(t.source) && known.has(t.target)) succ.set(t.source, [...(succ.get(t.source) ?? []), t.target]);
    const initials = m.model.states.filter(s => s.initial && known.has(s.name)).map(s => s.name);
    const paths = bfs(initials, succ);
    return (origin.states ?? []).every(v => {
        const id = idOf(m, v);
        return !!id && paths.has(id);
    });
}

function toFinding(m: ExtractedModel, name: string, expression: string, origin: SpecOrigin, source: Finding['source'], steps?: CounterexampleStep[]): Finding {
    let message = origin.message;
    if (steps && steps.length > 1) {
        message += ` Counterexample: ${steps.map(s => (s.event ? `${s.event} -> ${s.state}` : s.state)).join(', ')}.`;
    }
    return {
        rule: origin.rule,
        category: origin.category,
        severity: origin.severity,
        subject: m.subject,
        message,
        fix: origin.fix,
        loc: origin.loc,
        related: [...(origin.related ?? []), ...(steps?.map(s => s.loc).filter((l): l is NonNullable<typeof l> => !!l) ?? [])],
        model: m.id,
        spec: `${name} := ${expression}`,
        counterexample: steps,
        source,
        states: origin.states
    };
}

/** State ids of a trace -> code values with the event (and location) of each step. */
function replay(m: ExtractedModel, states: string[]): CounterexampleStep[] {
    const steps: CounterexampleStep[] = [];
    states.forEach((s, i) => {
        const prev = states[i - 1];
        const evidence = prev !== undefined ? m.evidence[`${prev}->${s}`]?.[0] : undefined;
        if (i > 0 && prev === s && !evidence) return; // stutter
        steps.push({ state: m.values[s] ?? s, event: evidence?.event, loc: evidence?.loc });
    });
    return steps;
}

// ---------------------------------------------------------- explicit checks

function explicitCheck(m: ExtractedModel, origin: SpecOrigin): { holds: boolean; path?: string[] } {
    const ids = (origin.states ?? []).map(v => idOf(m, v)).filter((x): x is string => !!x);
    const succ = new Map<string, string[]>();
    for (const s of m.model.states) succ.set(s.name, []);
    for (const t of m.model.transitions) succ.get(t.source)?.push(t.target);
    // Dead ends stutter, as in the generated nuXmv model.
    const stutter = new Set<string>();
    for (const [s, list] of succ) if (list.length === 0) {
        list.push(s);
        stutter.add(s);
    }
    const initials = m.model.states.filter(s => s.initial).map(s => s.name);
    if (initials.length === 0 && m.model.states[0]) initials.push(m.model.states[0].name);
    const paths = bfs(initials, succ);
    const reachable = [...paths.keys()];
    const canReach = (from: string, targets: Set<string>) => {
        const seen = bfs([from], succ);
        return [...seen.keys()].some(s => targets.has(s));
    };
    switch (origin.fallback) {
        case 'reach':
            return { holds: ids.every(s => paths.has(s)) };
        case 'avoid': {
            const bad = ids.find(s => paths.has(s));
            return bad ? { holds: false, path: paths.get(bad) } : { holds: true };
        }
        case 'settle': {
            const rest = new Set(ids);
            const stuck = reachable.find(s => !canReach(s, rest));
            return stuck ? { holds: false, path: paths.get(stuck) } : { holds: true };
        }
        case 'recover': {
            const [from, to] = ids;
            const stuck = reachable.find(s => s === from && !canReach(s, new Set([to])));
            return stuck ? { holds: false, path: paths.get(stuck) } : { holds: true };
        }
        case 'no-return': {
            const s = ids[0];
            if (!paths.has(s)) return { holds: true };
            for (const next of succ.get(s) ?? []) {
                if (next === s && stutter.has(s)) continue;
                const back = bfs([next], succ);
                if (back.has(s)) return { holds: false, path: [...paths.get(s)!, ...back.get(s)!] };
            }
            return { holds: true };
        }
        default:
            return { holds: true };
    }
}

function idOf(m: ExtractedModel, value: string): string | undefined {
    const entry = Object.entries(m.values).find(([, v]) => v === value);
    return entry?.[0] ?? (m.model.states.some(s => s.name === value) ? value : undefined);
}

/** Shortest path (list of states, start included) to every state reachable from the starts. */
function bfs(starts: string[], succ: Map<string, string[]>): Map<string, string[]> {
    const paths = new Map<string, string[]>();
    const queue: string[] = [];
    for (const s of starts) {
        if (!paths.has(s)) {
            paths.set(s, [s]);
            queue.push(s);
        }
    }
    while (queue.length) {
        const s = queue.shift()!;
        for (const t of succ.get(s) ?? []) {
            if (!paths.has(t)) {
                paths.set(t, [...paths.get(s)!, t]);
                queue.push(t);
            }
        }
    }
    return paths;
}
