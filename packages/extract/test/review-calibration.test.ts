import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    applyCalibration,
    calibrateReview,
    calibrationMarkdown,
    exemplarsFor,
    judgeMutation,
    mutatePatch,
    mutationGate,
    patchLines,
    proposeFixFor,
    rankPatches,
    type Finding,
    type LlmProvider,
    type MutationRun,
    type ReviewLabel
} from '../src/index.js';

const V = '0.2.1';
const finding = (rule: string, subject: string, file: string, patch?: { diff: string; verified: boolean; files?: Array<{ file: string; before: string; after: string }> }): Finding => ({
    rule,
    category: 'practice',
    severity: 'warning',
    subject,
    message: `${rule} on ${subject}`,
    fix: 'fix it',
    loc: { file, line: 3 },
    source: 'analysis',
    ...(patch ? { suggestedPatch: { ...patch, note: 'checked' } } : {})
});
const label = (rule: string, subject: string, file: string, verdict: ReviewLabel['verdict'], version = V): ReviewLabel => ({ key: `${rule}|${subject}|${file}`, rule, verdict, reply: `${verdict}. More words.`, pull: 7, version });

describe('calibrate-review', () => {
    const labels = [
        ...['a', 'b', 'c', 'd'].map(s => label('flag-argument', s, 'src/x.ts', 'false-positive')),
        label('flag-argument', 'e', 'src/x.ts', 'fixed'),
        ...['a', 'b', 'c', 'd', 'e'].map(s => label('resource-leak', s, 'src/y.ts', 'fixed')),
        // A release changes rules: answers to another minor version do not count for them.
        ...['a', 'b', 'c', 'd', 'e'].map(s => label('naming-convention', s, 'src/z.ts', 'false-positive', '0.1.9')),
        ...['a', 'b', 'c', 'd', 'e'].map(s => label('god-class', s, 'src/g.ts', 'declined'))
    ];
    const current = [finding('flag-argument', 'a', 'src/x.ts'), finding('naming-convention', 'a', 'src/z.ts'), finding('resource-leak', 'z', 'src/y.ts')];

    it('demotes noisy and set-aside rules of this version, and narrows a rule where its findings were disputed', () => {
        const c = calibrateReview(labels, { review: { rules: { 'god-class': 'inline' } } }, current, [], V);
        const action = Object.fromEntries(c.rules.map(r => [r.rule, r.action]));
        expect(action).toEqual({ 'flag-argument': 'summary', 'resource-leak': 'keep', 'god-class': 'keep' });
        expect(c.rules.find(r => r.rule === 'flag-argument')!.reason).toMatch(/20% of its answered findings/);
        expect(c.rules.find(r => r.rule === 'god-class')!.reason).toBe('review.rules keeps it inline');
        // Disputed findings still reported (any version), and only those.
        expect(c.ignore).toEqual([
            { rule: 'flag-argument', subject: 'a', file: 'src/x.ts', reason: 'false-positive. (#7)' },
            { rule: 'naming-convention', subject: 'a', file: 'src/z.ts', reason: 'false-positive. (#7)' }
        ]);
        expect(calibrateReview(labels, { ignore: [{ rule: 'flag-argument', subject: 'a', file: 'src/x.ts' }] }, current, [], V).ignore).toHaveLength(1);
        expect(calibrationMarkdown(c)).toMatch(/\| flag-argument \| 5 \| 4 \| 1 \| 0 \| 20% \| 100% \| \*\*summary\*\*/);
    });

    it('writes the demotions and ignore entries into the config, keeping what it says', () => {
        const c = calibrateReview(labels, {}, current, [], V);
        const raw = { languages: { typescript: {} }, review: { minAnswers: 5, rules: { 'flag-argument': 'inline' } }, ignore: [{ rule: 'x', reason: 'kept' }] };
        const next = applyCalibration(raw, c) as typeof raw;
        expect(next.languages).toEqual({ typescript: {} });
        // flag-argument stays inline as the config says; god-class's real findings were all set aside.
        expect(next.review).toEqual({ minAnswers: 5, rules: { 'flag-argument': 'inline', 'god-class': 'summary' } });
        expect(next.ignore.map(i => i.rule)).toEqual(['x', 'flag-argument', 'naming-convention']);
        expect(applyCalibration({}, c)).toMatchObject({ review: { rules: { 'flag-argument': 'summary' } } });
    });

    it('keeps verified patches as exemplars by language and rule, those accepted in review first', () => {
        const patch = (diff: string, verified = true) => ({ diff, verified });
        const patched = [
            finding('resource-leak', 'a', 'src/y.ts', patch('a long diff that was accepted')),
            finding('resource-leak', 'z', 'src/y.ts', patch('short')),
            finding('resource-leak', 'q', 'src/q.ts', patch('shorter')),
            finding('resource-leak', 'n', 'src/n.ts', patch('no', false)),
            finding('resource-leak', 'p', 'tool/p.py', patch('python'))
        ];
        const { exemplars } = calibrateReview(labels, {}, [], patched, V);
        expect(exemplars.map(e => [e.language, e.subject, e.accepted])).toEqual([
            ['typescript', 'a', true],
            ['typescript', 'z', false],
            ['py', 'p', false]
        ]);
        expect(exemplarsFor(exemplars, finding('resource-leak', 'k', 'src/k.tsx')).map(e => e.subject)).toEqual(['a', 'z']);
        expect(exemplarsFor(exemplars, finding('god-class', 'k', 'src/k.ts'))).toEqual([]);
    });

    it('shows the LLM the exemplars of the rule in its fix prompt', async () => {
        const prompts: string[] = [];
        const provider: LlmProvider = { name: 'mock', complete: async (_s, user) => (prompts.push(user), '{}') };
        const root = fileURLToPath(new URL('./fixtures/repair', import.meta.url));
        const leak = finding('resource-leak', 'Ticker interval this.timer', 'src/ticker.ts');
        const exemplars = [{ rule: 'resource-leak', language: 'typescript', file: 'src/old.ts', subject: 'Old timer', message: '', diff: '+    clearInterval(this.timer);', accepted: true }];
        await proposeFixFor(leak, root, provider, undefined, { exemplars });
        expect(prompts[0]).toMatch(/Earlier fixes of this rule in this project that passed the same checks \(and were accepted in review\)[\s\S]*clearInterval\(this.timer\)/);
        await proposeFixFor(leak, root, provider, undefined, { exemplars: [] });
        expect(prompts[1]).not.toMatch(/Earlier fixes/);
    });
});

describe('--verify-mutation', () => {
    const run = (mutants: Array<{ killed: boolean }>, extra: Partial<MutationRun> = {}): MutationRun => ({
        tests: ['npm test'],
        mutants: mutants.map((m, i) => ({ file: 'a.ts', line: i + 1, operator: 'negate equality', before: 'a === b', after: 'a !== b', ms: 1, ...m })),
        findings: [],
        score: mutants.length ? Math.round((mutants.filter(m => m.killed).length / mutants.length) * 100) : undefined,
        notes: [],
        ...extra
    });

    it('finds the lines a patch replaces and writes', () => {
        const files = [{ file: 'a.ts', before: 'a\nb\nc\nd', after: 'a\nB\nB2\nc\nd' }];
        expect(patchLines(files, 'before')).toEqual(new Map([['a.ts', new Set([2])]]));
        expect(patchLines(files, 'after')).toEqual(new Map([['a.ts', new Set([2, 3])]]));
        expect(patchLines([{ file: 'b.ts', before: 'x', after: 'x' }], 'after').size).toBe(0);
    });

    it('accepts a patch only if the tests kill its mutants and its lines score no lower', () => {
        expect(judgeMutation(run([{ killed: true }]), run([{ killed: true }, { killed: true }]))).toMatchObject({ ok: true, score: 100, mutants: 2 });
        expect(judgeMutation(run([]), run([]))).toMatchObject({ ok: true, note: 'no line it writes can be mutated' });
        expect(judgeMutation(run([]), run([{ killed: true }, { killed: false }]))).toMatchObject({ ok: false, score: 50, survived: [{ line: 2, after: 'a !== b' }] });
        expect(judgeMutation(run([]), run([], { tests: [], notes: ['no test command'] }))).toMatchObject({ ok: false, note: 'no test command' });
        expect(judgeMutation(run([]), run([], { testsFail: true, notes: ['The tests fail'] }))).toMatchObject({ ok: false, note: 'The tests fail' });
    });

    it('takes back the verification of a patch whose lines no test checks, and ranks the others', async () => {
        const files = (n: number) => [{ file: `f${n}.ts`, before: 'a', after: 'b' }];
        const findings = [finding('r', 'weak', 'f1.ts', { diff: 'd1', verified: true, files: files(1) }), finding('r', 'unverified', 'f2.ts', { diff: 'd2', verified: false, files: files(2) }), finding('r', 'tested', 'f3.ts', { diff: 'd3', verified: true, files: files(3) })];
        const root = mkdtempSync(join(tmpdir(), 'pflow-gate-'));
        try {
            const mutate = async (_root: string, _files: string[], changed: Map<string, Set<number>>) => run(changed.has('f1.ts') ? [{ killed: false }] : [{ killed: true }]);
            const gated = await mutationGate(root, findings, {}, { files: [], mutate });
            expect(gated.map(f => [f.subject, f.suggestedPatch?.verified])).toEqual([['weak', false], ['unverified', false], ['tested', true]]);
            expect(gated[0].suggestedPatch?.note).toMatch(/^Not verified by mutation testing: 1 of 1 mutant\(s\) of its lines survive the tests/);
            expect(gated[1].suggestedPatch?.mutation).toBeUndefined();
            expect(rankPatches(gated).map(f => f.subject)).toEqual(['tested', 'weak', 'unverified']);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('runs the project tests on mutants of the patched lines', async () => {
        const root = mkdtempSync(join(tmpdir(), 'pflow-mut-'));
        try {
            writeFileSync(join(root, 'calc.mjs'), 'export const add = (a, b) => a - b;\n');
            writeFileSync(join(root, 'strong.mjs'), "import { add } from './calc.mjs';\nif (add(2, 3) !== 5) process.exit(1);\n");
            writeFileSync(join(root, 'weak.mjs'), "import { add } from './calc.mjs';\nif (typeof add !== 'function') process.exit(1);\n");
            const fix = [{ file: 'calc.mjs', before: 'export const add = (a, b) => a - b;\n', after: 'export const add = (a, b) => a + b;\n' }];
            const strong = await mutatePatch(root, fix, {}, { files: ['calc.mjs'], test: 'node strong.mjs' });
            expect(strong).toMatchObject({ ok: true, score: 100, mutants: 1 });
            const weak = await mutatePatch(root, fix, {}, { files: ['calc.mjs'], test: 'node weak.mjs' });
            expect(weak).toMatchObject({ ok: false, score: 0, survived: [{ file: 'calc.mjs', line: 1, operator: 'swap arithmetic' }] });
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 60_000);
});
