import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { agentLines, failing, parseBlame, parseTraceRecords, readTraceRecords, traceIndex, tracedToAgent, type Finding } from '../src/index.js';

const FIXTURES = fileURLToPath(new URL('./fixtures/agent-trace', import.meta.url));
const REVISION = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

describe('Agent Trace records', () => {
    it('reads records as JSON and JSON Lines, skipping what is not a record', () => {
        const records = readTraceRecords(FIXTURES, undefined, ['.']);
        expect(records.map(r => r.id)).toEqual(['550e8400-e29b-41d4-a716-446655440000', '7d3c1f5e-0000-4000-8000-000000000001', '7d3c1f5e-0000-4000-8000-000000000002']);
        expect(parseTraceRecords('[{"files":[]},{"files":[]}]')).toHaveLength(2);
        expect(parseTraceRecords('{"version":"0.1.0"}')).toEqual([]);
    });

    it('skips malformed records and entries with a diagnostic, and keeps the valid ones around them', () => {
        const ai = { contributor: { type: 'ai' }, ranges: [{ start_line: 3, end_line: 4 }] };
        const lines = [
            JSON.stringify({ files: [null, { path: 'src/a.ts', conversations: 'none' }, { path: 'src/b.ts', conversations: [null, { ranges: {} }, { contributor: 'ai', ranges: [] }, ai] }] }),
            '{ not json',
            JSON.stringify({ vcs: { revision: 42 }, files: [{ path: 'src/c.ts', conversations: [ai] }] }),
            JSON.stringify({ files: [{ path: 'src/d.ts', conversations: [{ ...ai, ranges: [null, 'x', ...ai.ranges] }] }] })
        ];
        const diagnostics: string[] = [];
        const records = parseTraceRecords(lines.join('\n'), 'trace.jsonl', diagnostics);
        expect(records).toHaveLength(2);
        const index = traceIndex(records);
        expect([...index.byRevision.get('')!.entries()]).toEqual([['src/b.ts', [[3, 4]]], ['src/d.ts', [[3, 4]]]]);
        expect(diagnostics).toEqual([
            'trace.jsonl, line 2: not JSON',
            'trace.jsonl, line 1: files[0]: not a file entry with a path, skipped',
            'trace.jsonl, line 1: files[1]: no conversations array, skipped',
            'trace.jsonl, line 1: files[2].conversations[0]: not a conversation with a ranges array, skipped',
            'trace.jsonl, line 1: files[2].conversations[1]: not a conversation with a ranges array, skipped',
            'trace.jsonl, line 1: files[2].conversations[2]: contributor is not an object with a type, skipped',
            'trace.jsonl, line 3: vcs.revision is not a string, record skipped',
            'trace.jsonl, line 4: files[0].conversations[0].ranges[0]: not a range, skipped',
            'trace.jsonl, line 4: files[0].conversations[0].ranges[1]: not a range, skipped'
        ]);
    });

    it('keeps the ranges an AI wrote (ai and mixed), with a range contributor overriding its conversation', () => {
        const index = traceIndex(readTraceRecords(FIXTURES, undefined, ['.']));
        expect(index.byRevision.get(REVISION)?.get('src/utils/parser.ts')).toEqual([[42, 67]]);
        expect(index.byRevision.get(REVISION)?.get('src/utils/helpers.ts')).toEqual([[10, 25]]);
        // Records without a revision: about the files as they are; paths normalised.
        expect(index.byRevision.get('')?.get('src/a.ts')).toEqual([[1, 2]]);
        expect(index.byRevision.get('')?.get('src/b.ts')).toEqual([[5, 6]]);
    });

    it('finds a line through the commit that last touched it and its number there', () => {
        const index = traceIndex(readTraceRecords(FIXTURES, undefined, ['.']));
        const from = (line: number, file = 'src/utils/parser.ts') => ({ sha: REVISION, line, file });
        expect(tracedToAgent(index, 'src/utils/parser.ts', 100, from(50))).toBe(true);
        expect(tracedToAgent(index, 'src/utils/parser.ts', 50, from(100))).toBe(false);
        expect(tracedToAgent(index, 'src/utils/parser.ts', 71, from(71))).toBe(false);
        // Renamed since: the path in that commit counts.
        expect(tracedToAgent(index, 'src/parse.ts', 12, from(12, 'src/utils/helpers.ts'))).toBe(true);
        expect(tracedToAgent(index, 'src/utils/parser.ts', 50, { sha: 'f'.repeat(40), line: 50, file: 'src/utils/parser.ts' })).toBe(false);
        expect(tracedToAgent(index, 'src/b.ts', 6, undefined)).toBe(true);
    });

    it('parses git blame --porcelain, with the path a commit had', () => {
        const a = 'a'.repeat(40);
        const b = 'b'.repeat(40);
        const porcelain = [`${a} 10 1 2`, 'author X', 'filename old/name.ts', '\tline 1', `${a} 11 2`, '\tline 2', `${b} 1 3 1`, 'author Y', 'filename new/name.ts', '\tline 3', `${a} 20 4 1`, '\tline 4', ''].join('\n');
        expect([...parseBlame(porcelain, 'new/name.ts')]).toEqual([
            [1, { sha: a, line: 10, file: 'old/name.ts' }],
            [2, { sha: a, line: 11, file: 'old/name.ts' }],
            [3, { sha: b, line: 1, file: 'new/name.ts' }],
            [4, { sha: a, line: 20, file: 'old/name.ts' }]
        ]);
    });
});

describe('agent-written lines from Agent Trace records in a git repository', () => {
    const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Jane', GIT_AUTHOR_EMAIL: 'jane@example.org', GIT_COMMITTER_NAME: 'Jane', GIT_COMMITTER_EMAIL: 'jane@example.org' } }).trim();
    const record = (revision: string | undefined, start: number, end: number) => {
        const template = JSON.parse(readFileSync(join(FIXTURES, 'record.json'), 'utf8')) as { vcs?: unknown; files: unknown[] };
        return { ...template, vcs: revision ? { type: 'git', revision } : undefined, files: [{ path: 'src/total.ts', conversations: [{ contributor: { type: 'ai', model_id: 'anthropic/claude-opus-5-5' }, ranges: [{ start_line: start, end_line: end }] }] }] };
    };
    const changedAll = new Map([['src/total.ts', new Set([1, 2, 3, 4, 5, 6])]]);

    function repository(): string {
        const dir = mkdtempSync(join(tmpdir(), 'provenflow-agent-trace-'));
        mkdirSync(join(dir, 'src'));
        writeFileSync(join(dir, 'README.md'), 'base\n');
        git(dir, 'init', '-q');
        git(dir, 'add', '.');
        git(dir, 'commit', '-qm', 'base');
        // A commit by a person, no trailer: only the trace says an AI wrote lines 2-4.
        writeFileSync(join(dir, 'src/total.ts'), ['export function total(xs: number[]): number {', '    let sum = 0;', '    for (const x of xs) sum += x;', '    return sum;', '}', ''].join('\n'));
        git(dir, 'add', '.');
        git(dir, 'commit', '-qm', 'Add total');
        return dir;
    }

    it('reads .agent-trace/ records about the commit, and applies the stricter policy to those lines only', () => {
        const dir = repository();
        try {
            const sha = git(dir, 'rev-parse', 'HEAD');
            mkdirSync(join(dir, '.agent-trace'));
            writeFileSync(join(dir, '.agent-trace', 'trace.json'), JSON.stringify(record(sha, 2, 4)));
            const agents = agentLines(dir, 'HEAD~1', changedAll);
            expect([...(agents.lines.get('src/total.ts') ?? [])]).toEqual([2, 3, 4]);
            expect(agents.commits).toEqual([sha]);
            expect(agents.traced).toBe(3);
            const warning = (line: number): Finding => ({ rule: 'r', category: 'quality', severity: 'warning', subject: 's', message: 'm', fix: 'f', loc: { file: 'src/total.ts', line }, source: 'analysis' });
            expect(failing([warning(1), warning(3)], 'error', { lines: agents.lines, policy: {} }).map(f => f.loc!.line)).toEqual([3]);
            // A malformed record next to it is skipped and named; the valid one still counts.
            writeFileSync(join(dir, '.agent-trace', 'broken.json'), JSON.stringify({ files: [null, { path: 'src/total.ts', conversations: [{ ranges: null }] }] }));
            const withBroken = agentLines(dir, 'HEAD~1', changedAll);
            expect(withBroken.traced).toBe(3);
            expect(withBroken.skipped).toEqual([
                '.agent-trace/broken.json: files[0]: not a file entry with a path, skipped',
                '.agent-trace/broken.json: files[1].conversations[0]: not a conversation with a ranges array, skipped'
            ]);
            // A record about another revision does not count.
            writeFileSync(join(dir, '.agent-trace', 'trace.json'), JSON.stringify(record('0'.repeat(40), 2, 4)));
            expect(agentLines(dir, 'HEAD~1', changedAll).lines.size).toBe(0);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('reads records from git notes (refs/notes/agent-trace) and from the folders the config names', () => {
        const dir = repository();
        try {
            git(dir, 'notes', '--ref=agent-trace', 'add', '-m', JSON.stringify(record(undefined, 5, 5)), 'HEAD');
            expect([...(agentLines(dir, 'HEAD~1', changedAll).lines.get('src/total.ts') ?? [])]).toEqual([5]);
            mkdirSync(join(dir, 'traces'));
            writeFileSync(join(dir, 'traces', 'all.jsonl'), `${JSON.stringify(record(git(dir, 'rev-parse', '--short', 'HEAD'), 1, 1))}\n`);
            expect([...(agentLines(dir, 'HEAD~1', changedAll, { traces: ['traces'] }).lines.get('src/total.ts') ?? [])]).toEqual([1, 5]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
