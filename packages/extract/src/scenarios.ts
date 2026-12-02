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
    const settle = plan?.expect.settle ? settleOf(f, plan, context) : undefined;
    if (plan && python && plan.steps.every(s => s.mode === 'call')) return { runnable: true, text: settle ? pytestSettleTest(f, plan, source, settle) : pytestTest(f, plan, source) };
    const imported = source.startsWith('.') ? source : `./${source}`;
    if (plan && !python) return { runnable: true, text: settle ? vitestSettleTest(f, plan, imported, settle) : vitestTest(f, plan, imported) };
    return { runnable: false, text: python ? pytestSkeleton(f) : vitestSkeleton(f) };
}

/** How the test drives the code: to the violating state, or (can settle) to the state with no way out. */
function planFor(f: Finding, context: ScenarioContext): ReplayPlan | undefined {
    if (reachingIsTheBug(f)) return replayPlan(f, context.models, context.facts);
    if (f.rule !== 'cannot-settle' || !f.states?.length) return undefined;
    const plan = replayPlan(f, context.models, context.facts);
    return plan?.field && plan.steps.every(s => s.mode === 'call') ? { ...plan, expect: { settle: f.states } } : undefined;
}

/** What a "can always settle" test needs to find the resting values when it runs. */
interface Settle {
    /** The machine's key under `machines` in provenflow.config.json. */
    key: string;
    /** Its initial values, resting values whatever the config says. */
    initial: string[];
    /** provenflow.config.json, relative to the folder the test is written to. */
    config: string;
}

function settleOf(f: Finding, plan: ReplayPlan, context: ScenarioContext): Settle {
    const model = context.models.find(m => m.id === f.model);
    const initial = (model?.model.states ?? []).filter(s => s.initial).map(s => model!.values[s.name] ?? s.name).filter(v => v !== 'unset');
    const config = relative(context.folder, `${context.root}/provenflow.config.json`).split('\\').join('/');
    return { key: model?.configKey ?? f.subject, initial, config: config.startsWith('.') ? config : `./${config}` };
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
    return `${comment} After the calls of the counterexample, it looks for calls of up to ${SETTLE_DEPTH} of the methods callers can use (none
${comment} at first) that bring ${plan.field} back to a resting value, each on a new instance: the machine's initial
${comment} values, and its terminal states as provenflow.config.json declares them when the test runs (else those
${comment} of the analysis). It fails while there is no way out, and passes once the fix adds one: ${oneLine(f.fix)}`;
}

function vitestSettleTest(f: Finding, plan: ReplayPlan, source: string, settle: Settle): string {
    return `// Regression test written by pflow extract from a counterexample.
${header(f, '//')}${settleIntro(f, plan, '//')}
// Move it among the project's tests (and update the import and config paths) to keep the bug from coming back.
import { readFileSync } from 'node:fs';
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
        const values = restingValues(new URL(${JSON.stringify(settle.config)}, import.meta.url), ${JSON.stringify(settle.key)}, ${JSON.stringify(settle.initial)}, ${JSON.stringify(plan.expect.settle)});
        const hidden = hiddenIn(readFileSync(new URL(${JSON.stringify(source)}, import.meta.url), 'utf8'));
        const way = await wayOut(C, prefix, ${JSON.stringify(plan.field)}, values, ${SETTLE_DEPTH}, hidden);
        expect(way, \`no call of up to ${SETTLE_DEPTH} methods brings ${plan.field} back to \${values.map(v => \`'\${v}'\`).join(', ')}\`).toBeDefined();
    }, 120_000);
});
`;
}

function pytestSettleTest(f: Finding, plan: ReplayPlan, source: string, settle: Settle): string {
    const name = plan.file.split('/').pop()!.replace(/\.py$/, '');
    const fromHere = (path: string) => (path === '.' ? 'HERE' : `HERE / ${JSON.stringify(path)}`);
    return `"""Regression test written by pflow extract from a counterexample.

${header(f, '').replace(/^ /gm, '')}${settleIntro(f, plan, '').replace(/^ /gm, '')}
Move it among the project's tests (and update SOURCE and CONFIG) to keep the bug from coming back.
"""
from pathlib import Path

${PY_HARNESS}

${PY_SETTLE_HARNESS}

HERE = Path(__file__).resolve().parent
SOURCE = ${fromHere(source)}
CONFIG = ${fromHere(settle.config.replace(/^\.\//, ''))}
PREFIX = ${JSON.stringify(plan.steps.map(s => s.method))}


def test_counterexample():
    module = load(SOURCE, ${JSON.stringify(name)}, ${fromHere(dirname(source))})
    cls = getattr(module, ${JSON.stringify(plan.className)})
    o = create(cls)
    for m in PREFIX:
        call(o, m)
    values = resting_values(CONFIG, ${JSON.stringify(settle.key)}, ${JSON.stringify(settle.initial)}, ${JSON.stringify(plan.expect.settle)})
    way = way_out(cls, PREFIX, ${JSON.stringify(plan.field)}, values, ${SETTLE_DEPTH})
    assert way is not None, "no call of up to ${SETTLE_DEPTH} methods brings ${plan.field} back to " + ", ".join(f"'{v}'" for v in values)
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
