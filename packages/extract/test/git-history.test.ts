import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractProject, historyEntry, writeOutputs, type ExtractionResult } from '../src/index.js';

const quick = { analyzers: false, confirm: false, buildChecks: false } as const;
const SIX_MONTHS_AGO = new Date(Date.now() - 182 * 24 * 3600 * 1000).toISOString();

const branches = (name: string, n: number, version: number) =>
    `export function ${name}(x: number): number {\n${Array.from({ length: n }, (_, i) => `    if (x > ${i}) {\n        if (x % 2) {\n            x -= ${version};\n        }\n    }`).join('\n')}\n    return x;\n}\n`;

/**
 * A repository with three authors: Carol (gone: her commits are six months old) wrote legacy.ts alone;
 * Alice (two emails, joined by .mailmap) keeps changing core's a.ts and ui's b.ts together, though
 * neither imports the other (ui's c.ts and core's entry change together too, through an import); Bob alone changes the complex hot.ts.
 */
function buildRepository(dir: string): void {
    const write = (file: string, text: string) => {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), text);
    };
    const commit = (author: [string, string], message: string, date?: string) => {
        const env = { ...process.env, GIT_AUTHOR_NAME: author[0], GIT_AUTHOR_EMAIL: author[1], GIT_COMMITTER_NAME: author[0], GIT_COMMITTER_EMAIL: author[1], ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) };
        execFileSync('git', ['add', '.'], { cwd: dir });
        execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-qm', message], { cwd: dir, env });
    };
    const [carol, alice, aliceLaptop, bob]: Array<[string, string]> = [['Carol', 'carol@example.org'], ['Alice', 'alice@example.org'], ['alice', 'alice@laptop.example'], ['Bob', 'bob@example.org']];
    execFileSync('git', ['init', '-q'], { cwd: dir });
    write('.mailmap', 'Alice <alice@example.org> <alice@laptop.example>\n');
    write('packages/core/package.json', '{ "name": "core" }\n');
    write('packages/ui/package.json', '{ "name": "ui" }\n');
    write('packages/core/src/legacy.ts', 'export const legacy = 0;\n');
    write('packages/core/src/a.ts', 'export const a = 0;\n');
    write('packages/ui/src/b.ts', 'export const b = 0;\n');
    commit(carol, 'start', SIX_MONTHS_AGO);
    write('packages/core/src/legacy.ts', 'export const legacy = 1;\n');
    commit(carol, 'legacy', SIX_MONTHS_AGO);
    for (let i = 1; i <= 5; i++) {
        write('packages/core/src/a.ts', `export const a = ${i};\n`);
        write('packages/ui/src/b.ts', `export const b = ${i};\n`);
        commit(i % 2 ? alice : aliceLaptop, `a and b ${i}`);
    }
    // ui imports core through its entry: the coupling of the two is visible.
    for (let i = 1; i <= 5; i++) {
        write('packages/core/src/index.ts', `export const version = ${i};\n`);
        write('packages/ui/src/c.ts', `import { version } from 'core';\nexport const shown = version + ${i};\n`);
        commit(alice, `version ${i}`);
    }
    for (let i = 1; i <= 3; i++) {
        write('packages/core/src/hot.ts', branches('hot', 4, i));
        commit(bob, `hot ${i}`);
    }
}

describe('git history: ownership and change coupling', () => {
    let dir: string;
    let result: ExtractionResult;
    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), 'provenflow-git-history-'));
        buildRepository(dir);
        result = await extractProject(dir, { ...quick, config: { history: false } });
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('names the main author of each file and part, with .mailmap respected', () => {
        const o = result.quality.metrics.ownership!;
        expect(o).toMatchObject({ authors: 3, activeAuthors: 2, inactiveMonths: 3, anonymous: false });
        const a = o.files.find(f => f.file === 'packages/core/src/a.ts');
        expect(a).toMatchObject({ module: 'packages/core', changes: 6, authors: 2, mainAuthor: 'Alice', mainShare: 83, inactiveShare: 17 });
        expect(o.modules.find(m => m.module === 'packages/ui')).toMatchObject({ files: 2, changes: 11, authors: 2, mainAuthor: 'Alice', mainShare: 91 });
    });

    it('lists the files of authors who left and the hotspots of a single author', () => {
        const o = result.quality.metrics.ownership!;
        expect(o.knowledgeLossFiles).toBe(1);
        expect(o.knowledgeLoss[0]).toMatchObject({ file: 'packages/core/src/legacy.ts', mainAuthor: 'Carol', inactiveShare: 100 });
        expect(o.busFactorOne.map(f => [f.file, f.mainAuthor])).toEqual([['packages/core/src/hot.ts', 'Bob']]);
    });

    it('reports files of different packages that change together without an import', () => {
        const c = result.quality.metrics.coupling!;
        expect(c.pairs).toHaveLength(2);
        expect(c.pairs.find(p => p.files[0] === 'packages/core/src/index.ts')).toMatchObject({ files: ['packages/core/src/index.ts', 'packages/ui/src/c.ts'], crossing: true, imported: true });
        expect(c.pairs.find(p => p.files[0] === 'packages/core/src/a.ts')).toMatchObject({ files: ['packages/core/src/a.ts', 'packages/ui/src/b.ts'], modules: ['packages/core', 'packages/ui'], shared: 6, commits: [6, 6], confidence: 100, crossing: true, imported: false });
        expect(c.crossBoundary).toBe(1);
        expect(result.findings.filter(f => f.rule === 'change-coupling')).toHaveLength(1);
        const finding = result.findings.find(f => f.rule === 'change-coupling');
        expect(finding).toMatchObject({ category: 'architecture', severity: 'info', practice: 'orthogonality', loc: { file: 'packages/core/src/a.ts', line: 1 }, related: [{ file: 'packages/ui/src/b.ts', line: 1 }] });
    });

    it('writes the sections of report.md and the measures of the trends', () => {
        const out = join(dir, '.provenflow', 'extract');
        writeOutputs(result, out);
        const report = readFileSync(join(out, 'report.md'), 'utf8');
        expect(report).toContain('## Ownership');
        expect(report).toContain('| packages/core | 4 |');
        expect(report).toContain('Hotspots only one author changed');
        expect(report).toContain('## Change coupling');
        expect(report).toContain('| `packages/core/src/a.ts` | `packages/ui/src/b.ts` | 6 | 100% | **different parts, no import** |');
        const json = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')) as { quality: { metrics: { ownership: unknown; coupling: unknown } } };
        expect(json.quality.metrics.ownership).toBeDefined();
        expect(json.quality.metrics.coupling).toBeDefined();
        expect(historyEntry(result, '2026-01-01T00:00:00Z', 'abc').git).toEqual({ busFactorOneHotspots: 1, knowledgeLossFiles: 1, crossCoupling: 1 });
    });

    it('hides the names when asked, and follows the thresholds of the config', async () => {
        const hidden = await extractProject(dir, { ...quick, config: { history: false, hotspots: { ownership: { anonymous: true, inactiveMonths: 12 }, coupling: { minCommits: 7 } } } });
        const o = hidden.quality.metrics.ownership!;
        expect(JSON.stringify(o)).not.toMatch(/Alice|Bob|Carol|example/);
        expect(o.files.find(f => f.file === 'packages/core/src/a.ts')?.mainAuthor).toBe('author 1');
        expect(o.activeAuthors).toBe(3);
        expect(hidden.quality.metrics.coupling?.pairs).toEqual([]);
        const small = await extractProject(dir, { ...quick, config: { history: false, hotspots: { ownership: false, coupling: { maxFiles: 1 } } } });
        expect(small.quality.metrics.ownership).toBeUndefined();
        expect(small.quality.metrics.coupling).toMatchObject({ pairs: [], commits: 4 });
        const none = await extractProject(dir, { ...quick, config: { history: false, hotspots: false } });
        expect(none.quality.metrics.coupling).toBeUndefined();
        expect(none.findings.some(f => f.rule === 'change-coupling')).toBe(false);
    });
});
