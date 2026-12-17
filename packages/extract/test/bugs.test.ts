import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CATALOGUE, extractProject, quickFixes, type ExtractionResult, type Finding } from '../src/index.js';
import { nestedQuantifier } from '../src/quality/bug.js';
import { BUG_RULES, bugEdit } from '../src/quality/bugs.js';
import { pythonBugs } from '../src/quality/bugs-python.js';
import { typescriptBugs } from '../src/quality/bugs-typescript.js';
import { tokenize } from '../src/quality/tokens.js';

const tsRules = (code: string) => typescriptBugs('a.ts', code).map(b => b.rule);
const pyRules = (code: string) => pythonBugs(code, tokenize(code, 'a.py')).map(b => b.rule);

/** rule, code that breaks it, code that does not. */
const TYPESCRIPT: Array<[string, string, string]> = [
    ['nan-comparison', 'if (x === NaN) run();', 'if (Number.isNaN(x)) run();'],
    ['self-comparison', 'if (a.b === a.b) run();', 'if (a.b === a.c) run();'],
    ['loose-equality', "if (count == 0) run();", 'if (value == null) run();'],
    ['invalid-typeof', "if (typeof x === 'strng') run();", "if (typeof x === 'string') run();"],
    ['negated-instanceof', 'if (!error instanceof Error) run();', 'if (!(error instanceof Error)) run();'],
    ['assignment-in-condition', 'if (done = true) run();', 'while ((match = re.exec(text))) run();'],
    ['self-assignment', 'this.name = this.name;', 'this.name = name;'],
    ['duplicate-key', 'const o = { a: 1, b: 2, a: 3 };', 'const o = { a: 1, get b() { return 1; }, set b(v) {} };'],
    ['duplicate-case', "switch (k) { case 'a': run(); break; case 'a': stop(); break; }", "switch (k) { case 'a': run(); break; case 'b': stop(); break; }"],
    ['identical-branches', 'const v = ok ? load(a) : load(a);', 'const v = ok ? load(a) : load(b);'],
    ['switch-fall-through', 'switch (k) {\n    case 1:\n        run();\n    case 2:\n        stop();\n}', 'switch (k) {\n    case 1:\n        run();\n        // falls through\n    case 2:\n    case 3:\n        if (x) return 1; else return 2;\n    default:\n        stop();\n}'],
    ['unreachable-code', 'function f() {\n    return 1;\n    run();\n}', 'function f() {\n    return g();\n    function g() { return 1; }\n}'],
    ['lost-error-cause', "try { run(); } catch (e) {\n    throw new Error('failed');\n}", "try { run(); } catch (e) {\n    throw new Error(`failed: ${(e as Error).message}`);\n}"],
    ['return-in-finally', 'function f() { try { return run(); } finally { return 0; } }', 'function f() { try { return run(); } finally { const g = () => { return 0; }; g(); } }'],
    ['debugger-statement', 'function f() {\n    debugger;\n}', 'function f() {\n    const debug = true;\n}'],
    ['deprecated-buffer-constructor', 'const b = new Buffer(10);', 'const b = Buffer.alloc(10);'],
    ['async-promise-executor', 'new Promise(async resolve => resolve(await load()));', 'new Promise(resolve => resolve(1));'],
    ['async-foreach', 'items.forEach(async item => { await save(item); });', 'items.forEach(item => save(item));'],
    ['string-timer', "setTimeout('tick()', 100);", 'setTimeout(() => tick(), 100);'],
    ['parseint-without-radix', 'const n = parseInt(text);', 'const n = parseInt(text, 10);'],
    ['insecure-random', 'const resetToken = Math.random().toString(36);', 'const jitter = Math.random() * 100;'],
    ['weak-password-hash', "const digest = createHash('md5').update(password).digest('hex');", "const etag = createHash('md5').update(body).digest('hex');"],
    ['tls-verification-disabled', 'https.request({ host, rejectUnauthorized: false });', 'https.request({ host, rejectUnauthorized: true });'],
    ['redos-regex', 'const re = /^(\\w+\\s?)*$/;', 'const re = /^(\\d+\\.)+\\d+$/;']
];

const PYTHON: Array<[string, string, string]> = [
    ['mutable-default-argument', 'def add(item, items=[]):\n    items.append(item)\n', 'def add(item, items=None, name="x"):\n    items = items or []\n'],
    ['bare-except', 'try:\n    run()\nexcept:\n    log()\n', 'try:\n    run()\nexcept Exception:\n    log()\n'],
    ['literal-identity-comparison', 'if name is "admin":\n    run()\n', 'if name is None:\n    run()\n'],
    ['none-equality', 'if value == None:\n    run()\n', 'rows = session.query(User).filter(User.deleted == None)\n'],
    ['boolean-equality', 'if done == True:\n    run()\n', 'if done:\n    run()\n'],
    ['nan-comparison', 'if x == float("nan"):\n    run()\n', 'if math.isnan(x):\n    run()\n'],
    ['self-assignment', 'self.name = self.name\n', 'self.name = name\n'],
    ['assert-on-tuple', 'assert (count > 0, "count must be positive")\n', 'assert count > 0, "count must be positive"\n'],
    ['builtin-shadowing', 'def total(list):\n    return sum(list)\n', 'class Model:\n    id = 1\n    list = []\n    def filter(self, type):\n        return type\n'],
    ['unreachable-code', 'def f():\n    return 1\n    run()\n', 'def f():\n    if x:\n        return 1\n    run()\n'],
    ['return-in-finally', 'def f():\n    try:\n        return run()\n    finally:\n        return 0\n', 'def f():\n    try:\n        return run()\n    finally:\n        close()\n'],
    ['lost-error-cause', 'try:\n    run()\nexcept KeyError as e:\n    raise ValueError("missing")\n', 'try:\n    run()\nexcept KeyError as e:\n    raise ValueError("missing") from e\n'],
    ['debugger-statement', 'def f():\n    breakpoint()\n    run()\n', 'def f():\n    run()\n'],
    ['fstring-without-placeholders', 'print(f"done")\n', 'print(f"done {count}", f"a" f"{b}")\n'],
    ['unsafe-yaml-load', 'data = yaml.load(text)\n', 'data = yaml.load(text, Loader=yaml.SafeLoader)\n'],
    ['unsafe-deserialization', 'obj = pickle.loads(blob)\n', 'obj = json.loads(blob)\n'],
    ['subprocess-shell', 'subprocess.run(command, shell=True)\n', 'subprocess.run(["ls", path], shell=False)\n'],
    ['insecure-temp-file', 'path = tempfile.mktemp()\n', 'handle, path = tempfile.mkstemp()\n'],
    ['naive-utc-datetime', 'now = datetime.utcnow()\n', 'now = datetime.now(timezone.utc)\n'],
    ['weak-password-hash', 'hashed = hashlib.md5(password.encode()).hexdigest()\n', 'digest = hashlib.md5(body, usedforsecurity=False).hexdigest()\n'],
    ['insecure-random', 'session_token = "".join(random.choice(ALPHABET) for _ in range(32))\n', 'delay = random.uniform(0, 1)\n'],
    ['tls-verification-disabled', 'requests.get(url, verify=False)\n', 'requests.get(url, verify=CA_BUNDLE)\n'],
    ['redos-regex', 'NAME = re.compile(r"^([a-z]+)*$")\n', 'NAME = re.compile(r"^([a-z]+,)*$")\n']
];

describe('bug rules', () => {
    it('belong to a catalogue entry that lists them', () => {
        for (const [rule, def] of Object.entries(BUG_RULES)) expect(CATALOGUE.find(p => p.id === def.practice)?.rules, rule).toContain(rule);
    });

    it.each(TYPESCRIPT)('TypeScript: %s', (rule, bad, good) => {
        expect(tsRules(bad)).toContain(rule);
        expect(tsRules(good)).not.toContain(rule);
    });

    describe('commit-after-cancel', () => {
        const found = (code: string) => typescriptBugs('a.ts', code).filter(b => b.rule === 'commit-after-cancel');
        const BAD = `
class Segmenter {
    run(viz: Viz) {
        return this.session.withRun(async (session, signal) => {
            const frame = await this.read();
            signal.throwIfAborted();
            const out = await session.autoSegment(frame);
            const added = new Map<number, Region[]>();
            added.set(0, regionsOf(out));
            commitSlices(viz, added);
            return added.size;
        });
    }
}`;

        it('finds a write after an await that follows the last check, once per function', () => {
            const [bug, ...more] = found(BAD);
            expect(more).toEqual([]);
            expect(bug.line).toBe(10);
            expect(bug.code).toBe('commitSlices(viz, added); (after the await at line 7)');
        });

        it('finds a field set and a write call on another object, and one after a loop of awaits', () => {
            expect(found('async function f(s: AbortSignal) { if (s.aborted) return; const r = await load(); this.result = r; }')).toHaveLength(1);
            expect(found('async function f(token: Token) { for (const p of parts) { if (token.isCancellationRequested) return; await send(p); } store.addAll(parts); }')).toHaveLength(1);
        });

        it('stays quiet when the check comes after the last await, in functions that never check, and for cleanup', () => {
            expect(found(BAD.replace('            commitSlices', '            signal.throwIfAborted();\n            commitSlices'))).toEqual([]);
            expect(found('async function f(s: AbortSignal) { const r = await load(); if (!s.aborted) this.store.setRegions(r); }')).toEqual([]);
            expect(found('async function f() { const r = await load(); this.store.setRegions(r); }')).toEqual([]);
            expect(found('async function f(s: AbortSignal) { s.throwIfAborted(); try { this.result = await load(); } finally { this.busy = false; this.store.clear(); } }')).toEqual([]);
            expect(found('async function f(s: AbortSignal) { s.throwIfAborted(); const r = await load(); this.busy = false; const list: number[] = []; list.push(r); }')).toEqual([]);
            expect(found('async function f(s: AbortSignal) { s.throwIfAborted(); await load(); this.status$.next("done"); queue.then(() => this.store.setRegions([])); }')).toEqual([]);
        });
    });

    it.each(PYTHON)('Python: %s', (rule, bad, good) => {
        expect(pyRules(bad)).toContain(rule);
        expect(pyRules(good)).not.toContain(rule);
    });

    it('finds repeated groups of repeated parts in regular expressions, not separated ones', () => {
        expect(nestedQuantifier('(a+)+')).toBe(true);
        expect(nestedQuantifier('^(?:\\s*\\w+)*$')).toBe(true);
        expect(nestedQuantifier('(x|y+)+')).toBe(false);
        expect(nestedQuantifier('(\\s*,\\s*)*')).toBe(false);
        expect(nestedQuantifier('[(a+)+]')).toBe(false);
        expect(nestedQuantifier('(a{2})+')).toBe(false);
        expect(nestedQuantifier('^\\s*(\\w+\\s+)*enum')).toBe(false);
        expect(nestedQuantifier('(a*)*')).toBe(true);
    });

    it('leaves out the look-alikes found in libraries', () => {
        expect(tsRules("const s = a + (a.length > 0 ? ' ' : '') + b;")).not.toContain('identical-branches');
        expect(tsRules("switch (k) {\n    case 1: {\n        switch (j) {\n            case 0: return 'a';\n            default: return 'b';\n        }\n    }\n    case 2:\n        run();\n}")).not.toContain('switch-fall-through');
        expect(tsRules("switch (k) {\n    case 1:\n        switch (j) {\n            case 0: run(); break;\n            default: return 'b';\n        }\n    case 2:\n        run();\n}")).toContain('switch-fall-through');
        expect(tsRules("switch (k) {\n    case 1: {\n        run();\n        // Fall through\n    }\n    case 2: {\n    }\n    case 3:\n        run();\n}")).not.toContain('switch-fall-through');
        expect(tsRules("switch (k) {\n    case 1:\n        switch (j) {\n            case 0: return 'a';\n            default:\n        }\n    case 2:\n        run();\n}")).toContain('switch-fall-through');
        expect(tsRules("switch (k) {\n    case 1:\n        throw new TypeError('no');\n        break;\n}")).not.toContain('unreachable-code');
        expect(tsRules('try { run(); } catch (e) {\n    throw permissionError(path);\n}')).not.toContain('lost-error-cause');
        expect(pyRules('TimeoutError = TimeoutError\n')).not.toContain('self-assignment');
        expect(pyRules('try:\n    run()\nexcept:\n    cleanup()\n    raise\n')).not.toContain('bare-except');
        expect(pyRules('try:\n    run()\nexcept OSError as e:\n    raise RuntimeError(f"failed: {e}")\n')).not.toContain('lost-error-cause');
    });

    it('does not report code in strings or comments', () => {
        expect(tsRules("const s = 'if (x === NaN) debugger;'; // new Buffer(1)")).toEqual([]);
        expect(pyRules('s = "x == None"  # breakpoint()\n')).toEqual([]);
    });
});

describe('bug fixes', () => {
    const fixed = (file: string, rule: string, text: string) => {
        const finding = { rule, category: 'practice', severity: 'info', subject: 'f', message: '', fix: '', source: 'analysis', loc: { file, line: 0 } } as Finding;
        const bugs = file.endsWith('.py') ? pythonBugs(text, tokenize(text, file)) : typescriptBugs(file, text);
        finding.loc!.line = bugs.find(b => b.rule === rule)!.line;
        const edit = bugEdit(finding, text)!;
        return text.replace(edit.search, edit.replace);
    };

    it('rewrites TypeScript', () => {
        expect(fixed('a.ts', 'nan-comparison', 'if (x !== NaN) run();\n')).toBe('if (!Number.isNaN(x)) run();\n');
        expect(fixed('a.ts', 'self-comparison', 'if (n !== n) run();\n')).toBe('if (Number.isNaN(n)) run();\n');
        expect(fixed('a.ts', 'parseint-without-radix', "const n = parseInt('42px');\n")).toBe("const n = parseInt('42px', 10);\n");
        expect(fixed('a.ts', 'parseint-without-radix', 'const n = parseInt(-7.5) + parseInt(`1${rest}`);\n')).toBe('const n = parseInt(-7.5, 10) + parseInt(`1${rest}`);\n');
        expect(fixed('a.ts', 'loose-equality', 'if (n != 0) run();\n')).toBe('if (n !== 0) run();\n');
        expect(fixed('a.ts', 'negated-instanceof', 'if (!e instanceof Error) run();\n')).toBe('if (!(e instanceof Error)) run();\n');
        expect(fixed('a.ts', 'deprecated-buffer-constructor', 'const b = new Buffer(text);\n')).toBe('const b = Buffer.from(text);\n');
        expect(fixed('a.ts', 'lost-error-cause', "try { run(); } catch (e) { throw new Error('failed'); }\n")).toBe("try { run(); } catch (e) { throw new Error('failed', { cause: e }); }\n");
        expect(fixed('a.ts', 'unreachable-code', 'function f() {\n    return 1;\n    run();\n    stop();\n}\n')).toBe('function f() {\n    return 1;\n}\n');
        expect(fixed('a.ts', 'debugger-statement', 'run();\ndebugger;\nstop();\n')).toBe('run();\nstop();\n');
    });

    it('adds no radix where it could change what parseInt returns', () => {
        // parseInt('0x10') is 16 and parseInt('0x10', 10) is 0: only a decided base 10 gets the fix.
        for (const call of ['parseInt(text)', "parseInt('0x10')", "parseInt(' -0X1f')", 'parseInt(`0${rest}`)', "parseInt('' + text)", 'Number.parseInt(input.value)']) {
            const text = `const n = ${call};\n`;
            const bugs = typescriptBugs('a.ts', text).filter(b => b.rule === 'parseint-without-radix');
            expect(bugs, call).toHaveLength(1);
            expect(bugs[0].edit, call).toBeUndefined();
        }
    });

    it('rewrites Python', () => {
        expect(fixed('a.py', 'bare-except', 'try:\n    run()\nexcept:\n    log()\n')).toBe('try:\n    run()\nexcept Exception:\n    log()\n');
        expect(fixed('a.py', 'none-equality', 'if x != None:\n    run()\n')).toBe('if x is not None:\n    run()\n');
        expect(fixed('a.py', 'literal-identity-comparison', 'if x is not "a":\n    run()\n')).toBe('if x != "a":\n    run()\n');
        expect(fixed('a.py', 'assert-on-tuple', 'assert (ok, "message")\n')).toBe('assert ok, "message"\n');
        expect(fixed('a.py', 'fstring-without-placeholders', 'print(rf"done")\n')).toBe('print(r"done")\n');
        expect(fixed('a.py', 'unsafe-yaml-load', 'data = yaml.load(text)\n')).toBe('data = yaml.safe_load(text)\n');
        expect(fixed('a.py', 'lost-error-cause', 'try:\n    run()\nexcept KeyError as e:\n    raise ValueError("x")\n')).toBe('try:\n    run()\nexcept KeyError as e:\n    raise ValueError("x") from e\n');
        expect(fixed('a.py', 'unreachable-code', 'def f():\n    return 1\n    run()\n\n\ndef g():\n    pass\n')).toBe('def f():\n    return 1\n\n\ndef g():\n    pass\n');
        expect(fixed('a.py', 'debugger-statement', 'def f():\n    breakpoint()\n    run()\n')).toBe('def f():\n    run()\n');
    });
});

describe('bug rules on a project', () => {
    let dir: string;
    let result: ExtractionResult;
    const SOURCE = [
        'export async function save(id: string): Promise<void> {}',
        'export async function run(ids: string[], scores: number[]): Promise<number> {',
        "    save('a');",
        "    void save('b');",
        "    save('c').catch(() => undefined);",
        "    await save('d');",
        '    for (const i in ids) console.log(i);',
        '    for (const k in { a: 1 }) console.log(k);',
        '    delete ids[0];',
        '    scores.sort();',
        '    ids.sort();',
        '    scores.sort((a, b) => a - b);',
        '    return scores.length;',
        '}',
        ''
    ].join('\n');

    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), 'pflow-bugs-'));
        writeFileSync(join(dir, 'jobs.ts'), SOURCE);
        writeFileSync(join(dir, 'jobs.test.ts'), "import { save } from './jobs';\nsave('x');\n");
        result = await extractProject(dir, { config: {} });
    }, 120_000);
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const lines = (rule: string) => result.findings.filter(f => f.rule === rule).map(f => `${f.loc!.file}:${f.loc!.line}`);

    it('finds promises left floating with the type checker, not awaited, voided or caught ones, nor in tests', () => {
        expect(lines('floating-promise')).toEqual(['jobs.ts:3']);
        const [finding] = result.findings.filter(f => f.rule === 'floating-promise');
        expect(finding.practice).toBe('await-every-promise');
        expect(finding.subject).toBe('run');
    });

    it('finds for…in over arrays, delete of array elements and numeric sorts without a comparator', () => {
        expect(lines('for-in-array')).toEqual(['jobs.ts:7']);
        expect(lines('array-delete')).toEqual(['jobs.ts:9']);
        expect(lines('numeric-sort-without-comparator')).toEqual(['jobs.ts:10']);
    });

    it('drops the findings of entries left out of the selection', async () => {
        const skipped = await extractProject(dir, { config: { checks: { skip: ['await-every-promise'] } } });
        expect(skipped.findings.some(f => f.rule === 'floating-promise')).toBe(false);
        expect(skipped.findings.some(f => f.rule === 'for-in-array')).toBe(true);
    }, 120_000);

    it('proposes the mechanical fixes as quick fixes', () => {
        const text = "export function count(text: string): number {\n    return parseInt('8080') + text.length;\n}\n";
        const finding: Finding = { rule: 'parseint-without-radix', category: 'practice', severity: 'info', subject: 'count', message: '', fix: '', source: 'analysis', loc: { file: 'count.ts', line: 2 } };
        const [proposal] = quickFixes([finding], result.facts, result.models, () => text);
        expect(proposal.edits[0].replace).toContain("parseInt('8080', 10)");
        expect(proposal.explanation).toContain('radix');
    });
});
