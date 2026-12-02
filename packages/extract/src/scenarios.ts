/**
 * A test per counterexample, written next to the report. When the calls of the counterexample can be
 * made on the real code (the same plan as the replay), the test makes them and checks the property:
 * it fails while the bug is there and passes once it is fixed, so it can be moved into the project's
 * tests as a regression test. For "can always settle" (AG EF), the test drives the code to the last state
 * of the counterexample, then looks for calls that bring it back to a resting value: it fails while
 * there is no way out, and passes once the fix adds one. Otherwise it is a skeleton listing the steps,
 * to fill in.
 */
import { dirname, relative } from 'node:path';
import { formatLocation, type Facts } from './ir.js';
import type { ExtractedModel, Finding } from './models.js';
import { PY_HARNESS, PY_SETTLE_HARNESS, TS_HARNESS, TS_SETTLE_HARNESS } from './replay-harness.js';
import { replayPlan, type ReplayPlan } from './replay.js';

/** What a scenario needs to know: the finding, the analysis it comes from, and where it is written. */
export interface ScenarioContext {
    models: ExtractedModel[];
    facts: Facts;
    /** Absolute path of the analysed folder. */
    root: string;
    /** Absolute path of the folder the scenario is written to. */
    folder: string;
}

export interface Scenario {
    /** True when the test drives the real code; false for a skeleton. */
    runnable: boolean;
    text: string;
}

export function scenarioFor(f: Finding, context: ScenarioContext): Scenario {
    const python = !!f.loc?.file.endsWith('.py');
    const plan = planFor(f, context);
    const source = plan ? relative(context.folder, `${context.root}/${plan.file}`).split('\\').join('/') : '';
    if (plan && python && plan.steps.every(s => s.mode === 'call')) return { runnable: true, text: plan.expect.settle ? pytestSettleTest(f, plan, source) : pytestTest(f, plan, source) };
    const imported = source.startsWith('.') ? source : `./${source}`;
    if (plan && !python) return { runnable: true, text: plan.expect.settle ? vitestSettleTest(f, plan, imported) : vitestTest(f, plan, imported) };
    return { runnable: false, text: python ? pytestSkeleton(f) : vitestSkeleton(f) };
}

/** How the test drives the code: to the violating state, or (can settle) to the state with no way out. */
function planFor(f: Finding, context: ScenarioContext): ReplayPlan | undefined {
    if (reachingIsTheBug(f)) return replayPlan(f, context.models, context.facts);
    if (f.rule !== 'cannot-settle' || !f.states?.length) return undefined;
    const plan = replayPlan(f, context.models, context.facts);
    return plan?.field && plan.steps.every(s => s.mode === 'call') ? { ...plan, expect: { settle: f.states } } : undefined;
}

/**
 * True when the counterexample's last state is itself the violation (a leak, a lost write, a state the
 * property says is never reached), so that a test can check it is not reached. Not for properties such
 * as "can always get back" (AG EF), where the bug is the missing way out, not the state.
 */
function reachingIsTheBug(f: Finding): boolean {
    return f.rule === 'resource-leak' || f.rule === 'stale-write-after-await' || /:=\s*(A?G\s*)?!\s*\(/.test(f.spec ?? '');
}

function steps(f: Finding, comment: string): string {
    return (f.counterexample ?? []).map((c, i) => `${comment}   ${i}. ${c.event ? `${c.event}${c.loc ? ` (${formatLocation(c.loc)})` : ''} -> ` : 'start: '}${c.state}`).join('\n');
}

/** Text on one line, safe in a comment or a docstring. */
function oneLine(text: string): string {
    return text.replace(/\s*\n\s*/g, ' ').replace(/\*\//g, '* /').replace(/"""/g, "'''");
}

function header(f: Finding, comment: string): string {
    const replayed = f.confirmation ? `${comment} Replayed during the analysis: ${f.confirmation.status}. ${oneLine(f.confirmation.detail)}\n` : '';
    return `${comment} ${oneLine(f.message)}
${comment} Property: ${f.spec ?? '-'}
${comment} Counterexample:
${steps(f, comment)}
${replayed}`;
}

/** What the test expects of the code, so that it fails on the counterexample. */
function expectation(plan: ReplayPlan, language: 'ts' | 'py'): string {
    if (plan.expect.timersAtLeast !== undefined) return language === 'ts' ? `expect(running.size).toBeLessThan(${plan.expect.timersAtLeast});` : '';
    const bad = JSON.stringify(plan.expect.value ?? '');
    return language === 'ts' ? `expect(String(read(o, ${JSON.stringify(plan.field)}))).not.toBe(${bad});` : `assert str(read(o, ${JSON.stringify(plan.field)})) != ${bad}`;
}

function vitestTest(f: Finding, plan: ReplayPlan, source: string): string {
    const calls = plan.steps.map(s => (s.mode === 'start' ? `const started = start(o, '${s.method}');` : s.mode === 'finish' ? 'await started;' : `await call(o, '${s.method}');`));
    return `// Regression test written by pflow extract from a counterexample.
${header(f, '//')}// It fails while the bug is there, and passes once it is fixed:
//   ${oneLine(f.fix)}
// Move it among the project's tests (and update the import path) to keep the bug from coming back.
import { afterEach, describe, expect, it } from 'vitest';

${TS_HARNESS}
afterEach(restoreTimers);

describe(${JSON.stringify(`${f.subject}: ${f.rule}`)}, () => {
    it(${JSON.stringify(`holds along the counterexample (${f.spec ?? f.rule})`)}, async () => {
        countTimers();
        const mod: any = await import(${JSON.stringify(source)});
        const o: any = create(mod[${JSON.stringify(plan.className)}]);
        ${calls.join('\n        ')}
        ${expectation(plan, 'ts')}
    });
});
`;
}

function pytestTest(f: Finding, plan: ReplayPlan, source: string): string {
    const name = plan.file.split('/').pop()!.replace(/\.py$/, '');
    const fromHere = (path: string) => (path === '.' ? 'HERE' : `HERE / ${JSON.stringify(path)}`);
    return `"""Regression test written by pflow extract from a counterexample.

${header(f, '').replace(/^ /gm, '')}It fails while the bug is there, and passes once it is fixed: ${oneLine(f.fix)}
Move it among the project's tests (and update SOURCE) to keep the bug from coming back.
"""
from pathlib import Path

${PY_HARNESS}

HERE = Path(__file__).resolve().parent
SOURCE = ${fromHere(source)}


def test_counterexample():
    module = load(SOURCE, ${JSON.stringify(name)}, ${fromHere(dirname(source))})
    o = create(getattr(module, ${JSON.stringify(plan.className)}))
${plan.steps.map(s => `    call(o, ${JSON.stringify(s.method)})`).join('\n')}
    ${expectation(plan, 'py')}
`;
}

/** The search for a way out, as the tests write it: calls of at most this many methods. */
const SETTLE_DEPTH = 2;

function settleIntro(f: Finding, plan: ReplayPlan, comment: string): string {
    return `${comment} After the calls of the counterexample, it looks for calls of up to ${SETTLE_DEPTH} of the class's methods that bring
${comment} ${plan.field} back to a resting value, each on a new instance. It fails while there is none, and passes
${comment} once the fix adds a way out: ${oneLine(f.fix)}`;
}

function settleFailure(plan: ReplayPlan): string {
    return `no call of up to ${SETTLE_DEPTH} methods brings ${plan.field} back to ${plan.expect.settle!.map(v => `'${v}'`).join(', ')}`;
}

function vitestSettleTest(f: Finding, plan: ReplayPlan, source: string): string {
    return `// Regression test written by pflow extract from a counterexample.
${header(f, '//')}${settleIntro(f, plan, '//')}
// Move it among the project's tests (and update the import path) to keep the bug from coming back.
import { afterEach, describe, expect, it } from 'vitest';

${TS_HARNESS}
${TS_SETTLE_HARNESS}
afterEach(restoreTimers);

describe(${JSON.stringify(`${f.subject}: ${f.rule}`)}, () => {
    it(${JSON.stringify(`can settle after the counterexample (${f.spec ?? f.rule})`)}, async () => {
        countTimers();
        const mod: any = await import(${JSON.stringify(source)});
        const C = mod[${JSON.stringify(plan.className)}];
        const prefix = ${JSON.stringify(plan.steps.map(s => s.method))};
        const o: any = create(C);
        for (const m of prefix) await call(o, m);
        const way = await wayOut(C, prefix, ${JSON.stringify(plan.field)}, ${JSON.stringify(plan.expect.settle)}, ${SETTLE_DEPTH});
        expect(way, ${JSON.stringify(settleFailure(plan))}).toBeDefined();
    }, 120_000);
});
`;
}

function pytestSettleTest(f: Finding, plan: ReplayPlan, source: string): string {
    const name = plan.file.split('/').pop()!.replace(/\.py$/, '');
    const fromHere = (path: string) => (path === '.' ? 'HERE' : `HERE / ${JSON.stringify(path)}`);
    return `"""Regression test written by pflow extract from a counterexample.

${header(f, '').replace(/^ /gm, '')}${settleIntro(f, plan, '').replace(/^ /gm, '')}
Move it among the project's tests (and update SOURCE) to keep the bug from coming back.
"""
from pathlib import Path

${PY_HARNESS}

${PY_SETTLE_HARNESS}

HERE = Path(__file__).resolve().parent
SOURCE = ${fromHere(source)}
PREFIX = ${JSON.stringify(plan.steps.map(s => s.method))}


def test_counterexample():
    module = load(SOURCE, ${JSON.stringify(name)}, ${fromHere(dirname(source))})
    cls = getattr(module, ${JSON.stringify(plan.className)})
    o = create(cls)
    for m in PREFIX:
        call(o, m)
    way = way_out(cls, PREFIX, ${JSON.stringify(plan.field)}, ${JSON.stringify(plan.expect.settle)}, ${SETTLE_DEPTH})
    assert way is not None, ${JSON.stringify(settleFailure(plan))}
`;
}

function vitestSkeleton(f: Finding): string {
    return `// Scenario generated by pflow extract from a counterexample.
${header(f, '//')}// Replay these steps on the real code. If the final expectation fails, the bug is real: apply the fix
//   ${oneLine(f.fix)}
// If it passes, the model is coarser than the code: declare the guard or terminal state in provenflow.config.json.
import { describe, it } from 'vitest';

describe(${JSON.stringify(`${f.subject}: ${f.rule}`)}, () => {
    it.todo('drives the code along the counterexample and expects the property to hold');
});
`;
}

function pytestSkeleton(f: Finding): string {
    return `"""Scenario generated by pflow extract from a counterexample.

${header(f, '').replace(/^ /gm, '')}Replay these steps on the real code. If the final assertion fails, the bug is real: ${oneLine(f.fix)}
If it passes, the model is coarser than the code: declare the guard or terminal state in provenflow.config.json.
"""
import pytest


@pytest.mark.skip(reason="fill in the steps above, then remove this mark")
def test_counterexample():
    ...
`;
}
