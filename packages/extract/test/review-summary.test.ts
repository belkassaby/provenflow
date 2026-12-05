import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boundDiff, changeSummaryMarkdown, linkedIssues, runReview, summarizeChange, summaryPrompt, type ChangeIntent, type Finding, type LlmProvider } from '../src/index.js';

const quick = { analyzers: false, confirm: false } as const;
const INTENT: ChangeIntent = { source: 'pull request', title: 'Add receipts', body: 'Adds a receipt total. Also fixes rounding.', issues: [] };
const ANSWER = {
    areas: [{ area: 'Receipts', changes: ['Adds receiptTotal <script>', 'Pings @octocat'] }],
    intent: { match: 'partly', unmentioned: ['A new prices module'], untouched: ['Rounding'] },
    related: [
        { id: 'F1', change: 'receiptTotal' },
        { id: 'F99', change: 'invented' }
    ]
};

/** A fake provider: the summary's answer for the summary prompt, nothing for the analysis' own questions. */
function fakeLlm(answer: string | Error = JSON.stringify(ANSWER)): LlmProvider & { prompts: string[] } {
    const prompts: string[] = [];
    return {
        name: 'fake:model-1',
        prompts,
        async complete(system, user) {
            if (!/summarise a code change/.test(system)) return '{}';
            prompts.push(user);
            if (answer instanceof Error) throw answer;
            return answer;
        }
    };
}

function section(file: string, lines: number): string {
    return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,0 +1,${lines} @@\n${Array.from({ length: lines }, (_, i) => `+line ${i} of ${file}`).join('\n')}\n`;
}

const finding = (rule: string, file: string, line: number): Finding => ({ rule, category: 'quality', severity: 'warning', subject: 'x', message: `${rule} here`, fix: 'fix it', loc: { file, line } }) as Finding;

describe('the diff sent for the summary', () => {
    const diff = section('src/a.ts', 50) + section('src/b.ts', 50) + section('.env', 2) + section('vendor/lib.js', 5);

    it('is cut at the limit and names every changed file', () => {
        const bounded = boundDiff(diff, 1500, ['vendor/**']);
        expect(bounded.files).toEqual(['src/a.ts', 'src/b.ts', '.env', 'vendor/lib.js']);
        expect(bounded.withheld).toEqual(['.env', 'vendor/lib.js']);
        expect(bounded.text.length).toBeLessThanOrEqual(1501);
        expect(bounded.sent).toBeLessThan(bounded.total);
        expect(bounded.cut).toContain('src/b.ts');
        expect(bounded.text).not.toContain('of .env');
        expect(bounded.text).not.toContain('vendor/lib.js');
        const prompt = summaryPrompt(bounded, INTENT, []);
        expect(prompt).toContain(`cut at the limit of 1500`);
        expect(prompt).toContain('.env (content not sent)');
        expect(prompt).toContain('src/b.ts (cut at the limit)');
        expect(prompt).toContain('Title: Add receipts');
    });

    it('is whole under the limit', () => {
        const bounded = boundDiff(section('src/a.ts', 3));
        expect(bounded.sent).toBe(bounded.total);
        expect(bounded.cut).toEqual([]);
    });

    // Made when the test runs, so that no secret-shaped literal sits in this file.
    const token = ['gh', 'p_', 'Zq3vK8mPx2LwR7tYb9NcD4fHj6GsA1eUoQ5i'].join('');
    const apiKey = ['k9X', '2mQ7vL4pR8wT1zB6nY3cF5hJ0sD'].join('');

    it('leaves out the hunks that hold a secret, added or removed, and masks it elsewhere', () => {
        const diff = [
            'diff --git a/src/client.ts b/src/client.ts',
            '--- a/src/client.ts',
            '+++ b/src/client.ts',
            '@@ -1,3 +1,3 @@ export class Client {',
            ' const base = "https://api.example.com";',
            '-const auth = "Bearer none";',
            `+const auth = "${token}";`,
            ' export {};',
            '@@ -20,2 +20,2 @@ function retry() {',
            '-const delay = 10;',
            '+const delay = 20;',
            'diff --git a/src/settings.py b/src/settings.py',
            '--- a/src/settings.py',
            '+++ b/src/settings.py',
            '@@ -4,3 +4,2 @@',
            ' DEBUG = False',
            `-API_KEY = "${apiKey}"`,
            ' TIMEOUT = 30',
            '@@ -40,1 +39,1 @@',
            `-# old key: ${apiKey}`,
            '+# key rotated',
            ''
        ].join('\n');
        const bounded = boundDiff(diff);
        expect(bounded.text).not.toContain(token);
        expect(bounded.text).not.toContain(apiKey);
        expect(bounded.text).toContain('@@ -1,3 +1,3 @@\n[hunk not sent: it holds a secret]');
        expect(bounded.text).toContain('+const delay = 20;');
        expect(bounded.text).toContain('[hunk not sent: it holds a secret]\n@@ -40,1 +39,1 @@');
        expect(bounded.text).toContain('-# old key: [secret]');
        expect(bounded.redacted).toEqual(['src/client.ts', 'src/settings.py']);
        expect(bounded.withheld).toEqual([]);
        expect(summaryPrompt(bounded, INTENT, [])).toContain('src/client.ts (hunks with a secret not sent)');
    });

    it('sends a diff without secrets as it is', () => {
        const plain = section('src/a.ts', 3);
        expect(boundDiff(plain).text).toBe(plain);
        expect(boundDiff(plain).redacted).toEqual([]);
    });
});

describe('the summary of a change', () => {
    it('keeps only the findings it was given, and makes the text safe for a comment', async () => {
        const f = finding('long-function', 'src/a.ts', 3);
        const summary = await summarizeChange(fakeLlm(), boundDiff(section('src/a.ts', 3)), INTENT, [f]);
        expect(summary.related).toEqual([{ finding: f, change: 'receiptTotal' }]);
        expect(summary.intent).toMatchObject({ match: 'partly', unmentioned: ['A new prices module'], untouched: ['Rounding'] });
        const md = changeSummaryMarkdown(summary);
        expect(md).toContain('#### Summary (written by an LLM; not a finding)');
        expect(md).toContain('fake:model-1');
        expect(md).toContain('`long-function` (src/a.ts:3): receiptTotal');
        expect(md).not.toContain('<script>');
        expect(md).not.toContain('@octocat');
        expect(md).not.toContain('invented');
    });

    it('fails on an answer that is not the requested shape', async () => {
        await expect(summarizeChange(fakeLlm('no idea'), boundDiff(''), INTENT, [])).rejects.toThrow(/requested shape/);
    });

    it('reads the issues a description closes', async () => {
        const urls: string[] = [];
        const fetchImpl = (async (url: string) => {
            urls.push(url);
            return new Response(JSON.stringify({ title: 'Rounding is off', body: 'Totals round down.' }));
        }) as unknown as typeof fetch;
        const issues = await linkedIssues('Fixes #12, closes #12 and resolves #7', { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' }, fetchImpl);
        expect(urls).toEqual(['https://api.github.com/repos/o/r/issues/12', 'https://api.github.com/repos/o/r/issues/7']);
        expect(issues[0]).toContain('#12 Rounding is off');
        expect(await linkedIssues('Fixes #12', {}, fetchImpl)).toEqual([]);
    });
});

describe('a review with a summary', () => {
    let dir: string;
    let cache: string;
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'provenflow-summary-'));
        cache = mkdtempSync(join(tmpdir(), 'provenflow-summary-cache-'));
        const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Jane', GIT_AUTHOR_EMAIL: 'jane@example.org', GIT_COMMITTER_NAME: 'Jane', GIT_COMMITTER_EMAIL: 'jane@example.org' } });
        git('init', '-q');
        mkdirSync(join(dir, 'src'));
        writeFileSync(join(dir, 'src/prices.ts'), 'export function price(n: number): number {\n    return n * 2;\n}\n');
        git('add', '.');
        git('commit', '-qm', 'Prices');
        const branches = Array.from({ length: 12 }, (_, i) => `    if (x > ${i}) {\n        if (x % 2) {\n            for (let j = 0; j < x; j++) {\n                x -= j;\n            }\n        }\n    }`).join('\n');
        writeFileSync(join(dir, 'src/receipt.ts'), `export function receiptTotal(x: number): number {\n${branches}\n    return x;\n}\n`);
        git('add', '.');
        git('commit', '-qm', 'Add receipts');
    });
    afterAll(() => {
        rmSync(dir, { recursive: true, force: true });
        rmSync(cache, { recursive: true, force: true });
    });
    const review = (extra: object) => runReview(dir, { ...quick, base: 'HEAD~1', baseline: false, failOn: 'warning', intent: INTENT, cacheDir: cache, ...extra });

    it('has the section when asked for, and the same findings and gate as without', async () => {
        const without = await review({});
        const llm = fakeLlm();
        const run = await review({ llm, summary: true, summaryLimit: 300 });
        expect(without.summary).toBeUndefined();
        expect(run.summary?.model).toBe('fake:model-1');
        expect(run.summary?.diff.sent).toBeLessThan(run.summary!.diff.total);
        expect(llm.prompts[0]).toContain('src/receipt.ts');
        expect(run.failing.map(f => f.rule)).toEqual(without.failing.map(f => f.rule));
        expect(run.relevant.map(f => f.rule)).toEqual(without.relevant.map(f => f.rule));
        expect(run.failing.length).toBeGreaterThan(0);
    });

    it('is left out when not asked for, or without an LLM', async () => {
        const llm = fakeLlm();
        expect((await review({ llm })).summary).toBeUndefined();
        expect(llm.prompts).toEqual([]);
        const noLlm = await review({ config: { review: { summary: true } } });
        expect(noLlm.summary).toBeUndefined();
        expect(noLlm.notes.join('\n')).toMatch(/summary: left out, no LLM is configured/);
    });

    it('is left out with a note when the LLM fails, and the review goes on', async () => {
        const without = await review({});
        const run = await review({ llm: fakeLlm(new Error('HTTP 529 overloaded')), summary: true });
        expect(run.summary).toBeUndefined();
        expect(run.notes.join('\n')).toMatch(/summary: left out.*HTTP 529 overloaded/);
        expect(run.failing.map(f => f.rule)).toEqual(without.failing.map(f => f.rule));
    });
});
