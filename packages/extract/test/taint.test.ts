import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractProject, precisionOf, type ExtractionResult, type Finding, type TaintFlowFact } from '../src/index.js';
import { extractPython } from '../src/python-frontend.js';
import { withoutTaintDuplicates } from '../src/taint.js';
import { findTool } from '../src/tools/process.js';
import { extractTypeScript } from '../src/typescript-frontend.js';
import { scriptTaintFlows } from '../src/typescript-taint.js';

const TAINT = fileURLToPath(new URL('./fixtures/taint', import.meta.url));
const HAS_PYTHON = !!findTool('python3');

/** The `taint: <kind>` markers of a fixture, as `line kind`. */
function expected(file: string): string[] {
    return readFileSync(join(TAINT, file), 'utf8')
        .split('\n')
        .flatMap((text, i) => {
            const m = /(?:\/\/|#) taint: ([\w-]+)/.exec(text);
            return m ? [`${i + 1} ${m[1]}`] : [];
        });
}

/** Lines marked `safe`. */
function safeLines(file: string): number[] {
    return readFileSync(join(TAINT, file), 'utf8')
        .split('\n')
        .flatMap((text, i) => (/(?:\/\/|#) safe\b/.test(text) ? [i + 1] : []));
}

const found = (flows: TaintFlowFact[]) => flows.map(f => `${f.loc.line} ${f.kind}`).sort();

function checkFixture(flows: TaintFlowFact[], file: string): void {
    expect(found(flows)).toEqual(expected(file).sort());
    const safe = new Set(safeLines(file));
    expect(flows.filter(f => safe.has(f.loc.line))).toEqual([]);
}

describe('taint analysis of TypeScript', () => {
    const flows = extractTypeScript(TAINT, ['src/server.ts']).taintFlows;

    it('finds each kind of sink reached by request data, and not the sanitised or checked ones', () => {
        checkFixture(flows, 'src/server.ts');
        expect(new Set(flows.map(f => f.kind))).toEqual(new Set(['command-injection', 'code-injection', 'sql-injection', 'path-traversal', 'xss', 'open-redirect', 'deserialization', 'ssrf']));
    });

    it('follows data through a helper function of the same file, with the steps from the source to the sink', () => {
        const flow = flows.find(f => f.function === 'runTool')!;
        expect(flow).toMatchObject({ kind: 'command-injection', source: 'req.query', sink: 'child_process.exec', loc: { file: 'src/server.ts', line: 17 } });
        expect(flow.steps.map(s => s.loc.line)).toEqual([29, 30, 16, 17]);
        expect(flow.steps[0].value).toBe('req.query.args → args');
        expect(flow.steps[1]).toMatchObject({ value: 'runTool()', text: 'runTool(args);' });
    });

    it('carries data through what a helper returns', () => {
        const flow = flows.find(f => f.kind === 'sql-injection' && f.loc.line === 51)!;
        expect(flow.steps.map(s => s.value).join(' ; ')).toContain('normalise()');
    });

    it('reads JavaScript files with requires', () => {
        checkFixture(scriptTaintFlows(TAINT, ['src/legacy.js']), 'src/legacy.js');
    });
});

describe.skipIf(!HAS_PYTHON)('taint analysis of Python (needs python3)', () => {
    const flows = HAS_PYTHON ? extractPython(TAINT, ['py/app.py']).taintFlows : [];

    it('finds each kind of sink reached by request data, route parameters and argv, and not the sanitised or checked ones', () => {
        checkFixture(flows, 'py/app.py');
        expect(new Set(flows.map(f => f.kind))).toEqual(new Set(['command-injection', 'code-injection', 'sql-injection', 'path-traversal', 'xss', 'open-redirect', 'deserialization', 'ssrf']));
    });

    it('follows data through helper functions of the same file', () => {
        const helper = flows.find(f => f.function === 'run_tool')!;
        expect(helper).toMatchObject({ kind: 'command-injection', source: 'request.args', sink: 'os.system', loc: { line: 23 } });
        expect(helper.steps.map(s => s.loc.line)).toEqual([32, 21, 23]);
        const returned = flows.find(f => f.function === 'sql' && f.loc.line === 54)!;
        expect(returned.steps.map(s => s.value).join(' ; ')).toContain('normalise()');
    });

    it('takes route and query parameters as sources, except numbers', () => {
        expect(flows.find(f => f.loc.line === 63)?.source).toBe('route parameter name');
        expect(flows.find(f => f.loc.line === 98)?.source).toBe('query parameter q');
    });
});

describe('taint findings in the pipeline', () => {
    let dir: string;
    let result: ExtractionResult;
    let off: ExtractionResult;
    let local: ExtractionResult;
    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), 'pflow-taint-'));
        cpSync(TAINT, dir, { recursive: true });
        result = await extractProject(dir, { config: { hotspots: false }, analyzers: false, confirm: false, buildChecks: false });
        off = await extractProject(dir, { config: { hotspots: false, security: { taint: false } }, analyzers: false, confirm: false, buildChecks: false });
        local = await extractProject(dir, { config: { hotspots: false, security: { taint: { localSources: true } } }, analyzers: false, confirm: false, buildChecks: false });
    }, 120_000);
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('reports each flow as an error at the sink, with the path as its steps', () => {
        const taint = result.findings.filter(f => f.rule.startsWith('taint-'));
        const files = new Set(taint.map(f => f.loc!.file));
        expect(files.has('src/server.ts') && files.has('src/legacy.js')).toBe(true);
        if (HAS_PYTHON) expect(files.has('py/app.py')).toBe(true);
        const helper = taint.find(f => f.subject === 'runTool')!;
        expect(helper).toMatchObject({ rule: 'taint-command-injection', category: 'security', severity: 'error', source: 'analysis', loc: { file: 'src/server.ts', line: 17 } });
        expect(helper.message).toContain('`req.query` (line 29) reaches `child_process.exec`');
        expect(helper.counterexample!.map(s => s.loc!.line)).toEqual([29, 30, 16, 17]);
        expect(helper.related!.map(l => l.line)).toEqual([29, 30, 16]);
    });

    it('follows the command line and input() only with "taint": { "localSources": true }', () => {
        const fromCommandLine = (r: ExtractionResult) => r.findings.filter(f => f.rule.startsWith('taint-') && /`(process|sys)\.argv`/.test(f.message));
        expect(fromCommandLine(result)).toEqual([]);
        expect(fromCommandLine(local).map(f => f.subject)).toContain('runFromCommandLine');
        if (HAS_PYTHON) expect(fromCommandLine(local).some(f => f.loc?.file === 'py/app.py')).toBe(true);
    });

    it('does not count its paths as counterexamples in pflow bench', () => {
        expect(precisionOf(result.findings).filter(r => r.rule.startsWith('taint-'))).toEqual([]);
    });

    it('is turned off by "security": { "taint": false }', () => {
        expect(off.findings.filter(f => f.rule.startsWith('taint-'))).toEqual([]);
    });

    it('leaves out a Semgrep or CodeQL finding of the same kind on the same line', () => {
        const taint = result.findings.filter(f => f.rule === 'taint-command-injection' && f.loc?.line === 17);
        const tool = (rule: string, line: number, source: Finding['source'] = 'semgrep'): Finding => ({ rule, category: 'security', severity: 'error', subject: rule, message: '', fix: '', loc: { file: 'src/server.ts', line }, source });
        const tools = [tool('semgrep:js-command-injection', 17), tool('codeql:js/command-line-injection', 17, 'codeql'), tool('semgrep:js-hardcoded-secret', 17), tool('semgrep:js-command-injection', 18)];
        const kept = withoutTaintDuplicates([...taint, ...tools]);
        expect(kept.filter(f => f.source !== 'analysis').map(f => `${f.rule}:${f.loc!.line}`)).toEqual(['semgrep:js-hardcoded-secret:17', 'semgrep:js-command-injection:18']);
        expect(kept.filter(f => f.rule.startsWith('taint-'))).toEqual(taint);
    });

    it('keeps the Semgrep and CodeQL findings when the taint finding on their line is ignored', async () => {
        // The tools' findings are deduplicated against the taint findings left after ignore and selection.
        const ignored = await extractProject(dir, { config: { hotspots: false, ignore: [{ rule: 'taint-command-injection', reason: 'reviewed' }] }, analyzers: false, confirm: false, buildChecks: false });
        expect(ignored.findings.filter(f => f.rule === 'taint-command-injection')).toEqual([]);
        const codeql: Finding = { rule: 'codeql:js/command-line-injection', category: 'security', severity: 'error', subject: 'exec', message: '', fix: '', loc: { file: 'src/server.ts', line: 17 }, source: 'codeql' };
        expect(withoutTaintDuplicates([...ignored.findings, codeql])).toContain(codeql);
    });
});
