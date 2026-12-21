import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { changeContext, feedbackBlock, findingFeedback, fixWithLlm, patchFeedback, repairLoop, type ChangeContext, type Finding, type LlmProvider } from '../src/index.js';

const ROOT = fileURLToPath(new URL('./fixtures/repair', import.meta.url));

/** A provider that answers from a script and keeps the prompts it was given. */
function scripted(answers: unknown[]): LlmProvider & { prompts: string[] } {
    const prompts: string[] = [];
    return {
        name: 'mock:repair',
        prompts,
        async complete(_system, user) {
            prompts.push(user);
            const answer = answers[prompts.length - 1];
            return answer === undefined ? '{}' : JSON.stringify(answer);
        }
    };
}

const START = '    start(): void {\n        this.timer = setInterval(() => this.tick(), 1000);\n    }';
const TICK = '    private tick(): void {';
const DISPOSE = '    dispose(): void {\n        clearInterval(this.timer);\n    }\n\n';

let ctx: ChangeContext | undefined;
const context = async () => (ctx ??= await changeContext(ROOT, { analyzers: false, confirm: false, quickFixes: 0, llmFixes: 0 }));
const leak = async (): Promise<Finding> => (await context()).baseline.findings.find(f => f.rule === 'resource-leak')!;

describe('RepairFeedback of a finding', () => {
    it('says what must not be reached, the counterexample and where to edit', async () => {
        const f = await leak();
        const c = await context();
        const feedback = findingFeedback(f, c.baseline.models, c.baseline.verdicts);
        expect(feedback).toMatchObject({ attempt: 0, outcome: 'reported', finding: { rule: 'resource-leak', file: 'src/ticker.ts', line: 7 } });
        expect(feedback.violations[0].mustNotReach).toEqual(['leaked']);
        expect(feedback.violations[0].property).toBe('never_leaked := !(state = leaked)');
        expect(feedback.violations[0].counterexample?.map(s => s.state)).toEqual(['idle', 'held', 'leaked']);
        expect(feedback.allowedNextEdits.files).toEqual(['src/ticker.ts']);
        expect(feedback.allowedNextEdits.spans[0]).toMatchObject({ file: 'src/ticker.ts', from: 1 });
        expect(feedbackBlock([f], c.baseline.models, c.baseline.verdicts)).toMatch(/^RepairFeedback: [\s\S]*```json[\s\S]*"mustNotReach"/);
    });
});

describe('the bounded repair loop', () => {
    it('repairs against the exact feedback until the checks verify the change', async () => {
        const provider = scripted([
            // 1: an edit that does not match the file
            { edits: [{ file: 'src/ticker.ts', search: 'this.timer = setTimeout(', replace: 'x' }], explanation: 'clear the timeout' },
            // 2: a dispose method, but start() still acquires over a live timer
            { edits: [{ file: 'src/ticker.ts', search: TICK, replace: `${DISPOSE}${TICK}` }], explanation: 'add dispose' },
            // 3: release before acquiring again, and dispose
            {
                edits: [
                    { file: 'src/ticker.ts', search: START, replace: START.replace('        this.timer', '        clearInterval(this.timer);\n        this.timer') },
                    { file: 'src/ticker.ts', search: TICK, replace: `${DISPOSE}${TICK}` }
                ],
                explanation: 'clear before setting, and on dispose'
            }
        ]);
        const stages: string[] = [];
        const change = await fixWithLlm(await context(), await leak(), provider, e => e.type === 'stage' && stages.push(e.text));
        const patch = change.finding.suggestedPatch!;
        expect(change.error).toBeUndefined();
        expect(patch.verified).toBe(true);
        expect(patch.repair?.attempts).toBe(3);
        expect(patch.repair?.feedback.map(f => f.outcome)).toEqual(['edit-mismatch', 'still-reported']);
        // The second prompt carries the first rejection, the third the second, with the counterexample.
        expect(provider.prompts[0]).not.toMatch(/RepairFeedback/);
        expect(provider.prompts[1]).toMatch(/RepairFeedback:[\s\S]*"outcome": "edit-mismatch"/);
        expect(provider.prompts[2]).toMatch(/"outcome": "still-reported"[\s\S]*"mustNotReach": \[\s*"leaked"/);
        expect(provider.prompts[2]).toMatch(/Earlier: attempt 1: edit-mismatch/);
        expect(stages.filter(s => /^Attempt \d rejected/.test(s))).toHaveLength(2);
    });

    it('stops at the attempt limit, and never marks an unverified change verified', async () => {
        const provider = scripted([
            { edits: [{ file: 'src/ticker.ts', search: TICK, replace: `${DISPOSE}${TICK}` }], explanation: 'add dispose' },
            { edits: [{ file: 'src/ticker.ts', search: TICK, replace: `    // done\n${TICK}` }], explanation: 'it is fine, trust me: verified' }
        ]);
        const change = await fixWithLlm(await context(), await leak(), provider, undefined, 2);
        expect(change.finding.suggestedPatch?.verified).toBe(false);
        expect(change.finding.suggestedPatch?.repair?.attempts).toBe(2);
        expect(provider.prompts).toHaveLength(2);
    });

    it('stops when the LLM proposes nothing', async () => {
        const change = await fixWithLlm(await context(), await leak(), scripted([]), undefined, 3);
        expect(change.error).toMatch(/proposed no edit/);
    });

    it('turns a failing build into diagnostics and a new finding into a regression', () => {
        const original = { rule: 'r', category: 'practice', severity: 'warning', subject: 's', message: 'm', fix: 'f', loc: { file: 'a.ts', line: 3 }, source: 'analysis' } as const;
        const checks = [{ name: 'type check', command: 'tsc', ok: false, output: `${'x'.repeat(5000)}error TS2304`, ms: 1 }];
        const broken = { ...original, suggestedPatch: { diff: '', verified: false, note: 'fails', checks } };
        const build = patchFeedback(1, original, broken, { findings: [], models: [], verdicts: [] }, [original]);
        expect(build?.outcome).toBe('build-failed');
        expect(build?.diagnostics[0].output).toMatch(/^…x+error TS2304$/);
        expect(build?.diagnostics[0].output.length).toBeLessThanOrEqual(4001);
        const added = { ...original, rule: 'other', subject: 't' };
        const regression = patchFeedback(2, original, { ...original, suggestedPatch: { diff: '', verified: false, note: 'adds' } }, { findings: [added], models: [], verdicts: [] }, [original]);
        expect(regression).toMatchObject({ outcome: 'regression', violations: [{ rule: 'other' }] });
        expect(patchFeedback(1, original, { ...original, suggestedPatch: { diff: '', verified: true, note: 'ok' } }, undefined, [original])).toBeUndefined();
    });

    it('is bounded even when every attempt is rejected', async () => {
        let asked = 0;
        const result = await repairLoop(
            await leak(),
            4,
            async () => (asked++, { finding: await leak(), edits: [{ file: 'f', search: 'a', replace: 'b' }], explanation: '', by: 'mock' }),
            async p => ({ finding: { ...p.finding, suggestedPatch: { diff: '', verified: false, note: 'no' } } }),
            []
        );
        expect(asked).toBe(4);
        expect(result.history.map(h => h.attempt)).toEqual([1, 2, 3, 4]);
    });
});
