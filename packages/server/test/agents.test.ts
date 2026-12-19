import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROVENFLOW_VERSION } from '@provenflow/extract';
import { serveMcp } from '../src/mcp.js';

const QUALITY = fileURLToPath(new URL('../../extract/test/fixtures/quality', import.meta.url));
const CLI = fileURLToPath(new URL('../out/cli.js', import.meta.url));
const built = existsSync(CLI);
const CONFIG = { layers: [{ name: 'core', paths: ['src/core/**'], mayImport: [] }, { name: 'ui', paths: ['src/ui/**'], mayImport: ['core'] }] };

/** A git repository with the quality fixture committed. */
function repository(): string {
    const dir = mkdtempSync(join(tmpdir(), 'provenflow-agents-'));
    cpSync(QUALITY, dir, { recursive: true });
    writeFileSync(join(dir, 'provenflow.config.json'), JSON.stringify(CONFIG));
    git(dir, 'init', '-q');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    return dir;
}

function git(dir: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Jane', GIT_AUTHOR_EMAIL: 'jane@example.org', GIT_COMMITTER_NAME: 'Jane', GIT_COMMITTER_EMAIL: 'jane@example.org' } });
}

const COPY = `export function couponTotal(rows: { price: number; quantity: number; category: string }[], rate: number): number {
    let acc = 0;
    for (const row of rows) {
        const value = row.price * row.quantity;
        const duty = value * rate;
        if (row.category === 'food') {
            acc += value;
        } else if (row.category === 'books') {
            acc += value + duty / 2;
        } else if (row.category === 'toys') {
            acc += value + duty * 2;
        } else if (row.category === 'music') {
            acc += value + duty * 3;
        } else {
            acc += value + duty;
        }
    }
    return acc;
}
`;

describe('MCP server', () => {
    let dir: string;
    beforeAll(() => (dir = repository()));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    type Reply = { id: number; result?: { content?: Array<{ text: string }>; tools?: Array<{ name: string }>; structuredContent?: Record<string, any>; isError?: boolean }; error?: unknown };
    async function session(requests: unknown[]): Promise<Reply[]> {
        const input = new PassThrough();
        const output = new PassThrough();
        const chunks: string[] = [];
        output.on('data', c => chunks.push(String(c)));
        const done = serveMcp(input, output);
        for (const r of requests) input.write(`${JSON.stringify(r)}\n`);
        input.end();
        await done;
        return chunks.join('').split('\n').filter(Boolean).map(l => JSON.parse(l));
    }

    it('lists its tools and answers with the project conventions, existing code and the review of a change', async () => {
        const replies = await session([
            { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
            { jsonrpc: '2.0', method: 'notifications/initialized' },
            { jsonrpc: '2.0', id: 2, method: 'tools/list' },
            { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'project_conventions', arguments: { path: dir } } },
            { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'find_existing_code', arguments: { path: dir, code: COPY, language: 'ts' } } },
            { jsonrpc: '2.0', id: 6, method: 'nope' }
        ]);
        // The agent wrote the copy anyway: the review of its change says so.
        writeFileSync(join(dir, 'src/ui/coupons.ts'), COPY);
        replies.splice(4, 0, ...(await session([{ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'review_changes', arguments: { path: dir } } }])));
        expect(replies.map(r => r.id)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(replies[1].result!.tools!.map(t => t.name)).toEqual(['project_conventions', 'find_existing_code', 'review_changes', 'propose_fix']);
        expect(replies[2].result!.content![0].text).toMatch(/ui \(src\/ui\/\*\*\): may import core/);
        expect(replies[3].result!.content![0].text).toMatch(/totalPrice|cartTotal/);
        expect(replies[4].result!.content![0].text).toMatch(/duplicated-code/);
        expect(replies[5].error).toBeTruthy();
        rmSync(join(dir, 'src/ui/coupons.ts'));
    });

    it('answers review_changes and propose_fix with RepairFeedback: what to keep true and where to edit', async () => {
        writeFileSync(join(dir, 'src/ui/coupons.ts'), COPY);
        const call = (id: number, name: string, args: Record<string, unknown>) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { path: dir, ...args } } });
        const [review] = await session([call(1, 'review_changes', {})]);
        const structured = review.result!.structuredContent!;
        expect(structured['failing']).toBeGreaterThan(0);
        const clone = (structured['findings'] as Array<Record<string, any>>).find(f => f['finding'].rule === 'duplicated-code')!;
        expect(clone).toMatchObject({ attempt: 0, outcome: 'reported', finding: { file: 'src/ui/coupons.ts' } });
        expect(clone['allowedNextEdits'].files).toContain('src/ui/coupons.ts');
        expect(review.result!.content![0].text).toMatch(/RepairFeedback: [\s\S]*"allowedNextEdits"/);
        const [fix, bad] = await session([
            call(2, 'propose_fix', { rule: 'duplicated-code', file: 'src/ui/coupons.ts', line: clone['finding'].line }),
            call(3, 'propose_fix', { rule: 'duplicated-code', file: 'src/ui/coupons.ts', llm: 'nope:model' })
        ]);
        const proposed = fix.result!.structuredContent!;
        expect(Object.keys(proposed)).toEqual(['verified', 'by', 'attempts', 'diff', 'feedback']);
        // Without a verified change, the agent gets the feedback to repair against instead.
        if (!proposed['verified']) expect(proposed['feedback'][0].finding.rule).toBe('duplicated-code');
        expect(bad.result!.isError).toBe(true);
        rmSync(join(dir, 'src/ui/coupons.ts'));
    });
});

describe.skipIf(!built)('pflow commands (built CLI)', () => {
    let dir: string;
    beforeAll(() => (dir = repository()));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const pflow = (args: string[], input?: string) => spawnSync('node', [CLI, ...args], { cwd: dir, encoding: 'utf8', input });

    it('baseline: only findings beyond it fail; --update only shrinks it', () => {
        expect(pflow(['extract', '.', '--no-analyzers', '--no-confirm', '--no-baseline', '-q', '-o', join(dir, '.out')]).status).toBe(5);
        expect(pflow(['baseline', '.', '--no-analyzers', '-q']).status).toBe(0);
        const baseline = JSON.parse(readFileSync(join(dir, 'provenflow-baseline.json'), 'utf8')) as { entries: unknown[] };
        expect(baseline.entries.length).toBeGreaterThan(3);
        expect(pflow(['extract', '.', '--no-analyzers', '--no-confirm', '-q', '-o', join(dir, '.out')]).status).toBe(0);
        writeFileSync(join(dir, 'src/ui/coupons.ts'), COPY);
        const after = pflow(['extract', '.', '--no-analyzers', '--no-confirm', '--fail-on', 'warning', '-o', join(dir, '.out')]);
        expect(after.status).toBe(5);
        expect(after.stdout).toMatch(/New findings:[\s\S]*src\/ui\/coupons.ts/);
        rmSync(join(dir, 'src/ui/coupons.ts'));
    });

    it('hook post-edit: exit 2 with the findings of the file just written', () => {
        writeFileSync(join(dir, 'src/ui/coupons.ts'), COPY);
        const r = pflow(['hook', 'post-edit'], JSON.stringify({ cwd: dir, tool_input: { file_path: join(dir, 'src/ui/coupons.ts') } }));
        expect(r.status).toBe(2);
        expect(r.stderr).toMatch(/duplicated-code/);
        expect(r.stderr).toMatch(/RepairFeedback: [\s\S]*"allowedNextEdits"/);
        expect(pflow(['hook', 'stop'], JSON.stringify({ cwd: dir, stop_hook_active: true })).status).toBe(0);
        rmSync(join(dir, 'src/ui/coupons.ts'));
        expect(pflow(['hook', 'stop'], JSON.stringify({ cwd: dir })).status).toBe(0);
    });

    it('extract: --llm-repair-attempts takes a whole number of 1 or more', () => {
        const r = pflow(['extract', '.', '--no-analyzers', '--llm-repair-attempts', '0', '-q']);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/--llm-repair-attempts takes a whole number of 1 or more, not '0'/);
    });

    it('calibrate-review: rules to the summary, ignore entries and exemplars from the answers and the reports', () => {
        const version = PROVENFLOW_VERSION;
        const labels = ['a', 'b', 'c', 'd', 'e'].map((s, i) => ({ key: `flag-argument|${s}|src/x.ts`, rule: 'flag-argument', verdict: i ? 'false-positive' : 'fixed', reply: 'Not used that way.', pull: 3, version }));
        writeFileSync(join(dir, 'answers.json'), JSON.stringify({ repository: 'o/r', labels }));
        const finding = { rule: 'flag-argument', category: 'practice', severity: 'info', subject: 'b', message: 'm', fix: 'f', loc: { file: 'src/x.ts', line: 1 }, source: 'analysis', suggestedPatch: { diff: '+fixed', verified: true, note: 'ok' } };
        writeFileSync(join(dir, 'report.json'), JSON.stringify({ findings: [finding] }));
        const r = pflow(['calibrate-review', '.', '--feedback', 'answers.json', '--report', 'report.json', '--write', '--config', 'calibrated.json']);
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/\| flag-argument \| 5 \| 4 \| 1 \| 0 \| 20% \| 100% \| \*\*summary\*\*/);
        expect(JSON.parse(readFileSync(join(dir, 'calibrated.json'), 'utf8'))).toEqual({
            review: { rules: { 'flag-argument': 'summary' } },
            ignore: [{ rule: 'flag-argument', subject: 'b', file: 'src/x.ts', reason: 'Not used that way. (#3)' }]
        });
        expect(JSON.parse(readFileSync(join(dir, '.provenflow/exemplars.json'), 'utf8')).exemplars).toMatchObject([{ rule: 'flag-argument', diff: '+fixed', accepted: false }]);
        expect(pflow(['calibrate-review', '.', '--feedback', 'none.json', '--report', 'none.json']).status).toBe(2);
    });

    it('compare: the quality of two versions side by side', () => {
        writeFileSync(join(dir, 'src/ui/coupons.ts'), COPY);
        const r = pflow(['compare', '.', '--base', 'HEAD', '-q']);
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/\| clones \(copied blocks\) \| 1 \| 2 \| \+1 \(\+100%\) ✗ \|/);
        rmSync(join(dir, 'src/ui/coupons.ts'));
    });

    it('init: a config proposed from the code and the language standards', () => {
        const out = join(dir, 'proposed.json');
        const r = pflow(['init', '.', '-o', out]);
        expect(r.status).toBe(0);
        const config = JSON.parse(readFileSync(out, 'utf8'));
        expect(config.languages.typescript.limits.functionLines).toBe(50);
        expect(config.languages.python.naming.function).toBe('snake_case');
        expect(config.baseline).toBe('provenflow-baseline.json');
    });
});
