import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { dependencyGraph, installation } from '../src/advisories/graph.js';
import { vulnerableDependencies } from '../src/advisories/osv.js';
import { symbolsOf } from '../src/advisories/reachability.js';
import { emptyFacts, type Facts, type Language, type ModuleFact } from '../src/ir.js';

const scratch = mkdtempSync(join(tmpdir(), 'provenflow-reachability-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const npm = (name: string, version: string, dependencies?: Record<string, string>) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, ...(dependencies ? { dependencies } : {}) });

const LOCK = {
    name: 'shop',
    lockfileVersion: 3,
    packages: {
        '': { name: 'shop', dependencies: { lodash: '^4', express: '^4', 'left-pad': '^1' } },
        'node_modules/lodash': npm('lodash', '4.17.20'),
        'node_modules/left-pad': npm('left-pad', '1.3.0'),
        'node_modules/express': npm('express', '4.17.0', { 'body-parser': '1.19.0' }),
        'node_modules/body-parser': npm('body-parser', '1.19.0', { qs: '6.7.0' }),
        'node_modules/qs': npm('qs', '6.7.0')
    }
};

const POETRY = `[[package]]
name = "requests"
version = "2.19.0"

[package.dependencies]
urllib3 = ">=1.21.1"
certifi = "*"

[[package]]
name = "urllib3"
version = "1.24.1"

[[package]]
name = "certifi"
version = "2018.1.18"
`;

const PYPROJECT = `[tool.poetry.dependencies]
python = "^3.10"
requests = "^2.19"
`;

function write(root: string, files: Record<string, string>): void {
    for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
    }
}

function moduleOf(file: string, language: Language, specifiers: string[]): ModuleFact {
    return { file, language, lines: 10, imports: specifiers.map((specifier, i) => ({ specifier, loc: { file, line: i + 1 }, typeOnly: false })), mutableGlobals: [], mutations: 0, reassignments: 0, immutableDeclarations: 0, isTest: false };
}

function project(): { root: string; facts: Facts } {
    const root = mkdtempSync(join(scratch, 'p-'));
    write(root, {
        'package-lock.json': JSON.stringify(LOCK, null, 2),
        'src/app.ts': "import _ from 'lodash';\nimport { helper } from './helper';\n\nexport const page = _.template('<%= name %>');\n",
        'py/poetry.lock': POETRY,
        'py/pyproject.toml': PYPROJECT,
        'py/client.py': 'import requests\n\nrequests.get("https://example.org")\n',
        'go/go.mod': 'module example.org/app\n\nrequire (\n\tgolang.org/x/text v0.3.0\n\tgolang.org/x/net v0.0.1 // indirect\n)\n',
        'go/main.go': 'package main\n\nimport "golang.org/x/text/language"\n\nfunc main() { language.Parse("en") }\n'
    });
    const facts: Facts = {
        ...emptyFacts(root),
        modules: [moduleOf('src/app.ts', 'typescript', ['lodash', './helper']), moduleOf('py/client.py', 'python', ['requests']), moduleOf('go/main.go', 'go', ['"golang.org/x/text/language"'])]
    };
    facts.modules[0].imports[1].resolved = 'src/helper.ts';
    return { root, facts };
}

const ADVISORIES: Record<string, unknown> = {
    'GHSA-lodash': { id: 'GHSA-lodash', summary: 'Command Injection in lodash', database_specific: { severity: 'HIGH' }, affected: [{ package: { name: 'lodash', ecosystem: 'npm' }, ecosystem_specific: { affected_functions: ['lodash.template'] } }] },
    'GHSA-qs': { id: 'GHSA-qs', summary: 'Prototype pollution in qs', database_specific: { severity: 'HIGH' }, affected: [{ package: { name: 'qs', ecosystem: 'npm' }, ranges: [{ events: [{ fixed: '6.7.3' }] }] }] },
    'GHSA-left-pad': { id: 'GHSA-left-pad', summary: 'ReDoS in left-pad', database_specific: { severity: 'MODERATE' } },
    'MAL-2025-1': { id: 'MAL-2025-1', summary: 'Malicious code in body-parser' },
    'GHSA-urllib3': { id: 'GHSA-urllib3', summary: 'CRLF injection in urllib3', database_specific: { severity: 'HIGH' } },
    'GHSA-requests': { id: 'GHSA-requests', summary: 'Credentials leak in requests', database_specific: { severity: 'MODERATE' } },
    'GO-2020-0015': { id: 'GO-2020-0015', summary: 'Infinite loop in golang.org/x/text', affected: [{ package: { name: 'golang.org/x/text', ecosystem: 'Go' }, ecosystem_specific: { imports: [{ path: 'golang.org/x/text/encoding/unicode', symbols: ['utf16Decoder.Transform', 'bomOverride.Transform'] }] } }] },
    'GO-2021-0001': { id: 'GO-2021-0001', summary: 'Panic in golang.org/x/net', database_specific: { severity: 'HIGH' } }
};

const VULNS: Record<string, string[]> = {
    'npm|lodash': ['GHSA-lodash'],
    'npm|qs': ['GHSA-qs'],
    'npm|left-pad': ['GHSA-left-pad'],
    'npm|body-parser': ['MAL-2025-1'],
    'PyPI|urllib3': ['GHSA-urllib3'],
    'PyPI|requests': ['GHSA-requests'],
    'Go|golang.org/x/text': ['GO-2020-0015'],
    'Go|golang.org/x/net': ['GO-2021-0001']
};

const osv = (async (url: string, init?: RequestInit) => {
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    if (url.endsWith('/v1/querybatch')) {
        const { queries } = JSON.parse(String(init!.body)) as { queries: Array<{ package: { name: string; ecosystem: string } }> };
        return json({ results: queries.map(q => ({ vulns: (VULNS[`${q.package.ecosystem}|${q.package.name}`] ?? []).map(id => ({ id })) })) });
    }
    return json(ADVISORIES[decodeURIComponent(url.split('/').pop()!)]);
}) as typeof fetch;

describe('reachability of vulnerable and malicious dependencies', () => {
    it('reads who brings in each package from the lockfiles', () => {
        const { root } = project();
        const graph = dependencyGraph(root, 'package-lock.json')!;
        expect(installation(graph, 'lodash')).toEqual({ direct: true });
        expect(installation(graph, 'qs')).toEqual({ direct: false, via: ['express', 'body-parser'] });
        const poetry = dependencyGraph(root, 'py/poetry.lock')!;
        expect(installation(poetry, 'Requests')).toEqual({ direct: true });
        expect(installation(poetry, 'urllib3')).toEqual({ direct: false, via: ['requests'] });
        const go = dependencyGraph(root, 'go/go.mod')!;
        expect(installation(go, 'golang.org/x/net')).toEqual({ direct: false });
    });

    it('reads pip-compile\'s "via" comments and uv.lock\'s own entry', () => {
        const root = mkdtempSync(join(scratch, 'p-'));
        write(root, {
            'requirements.txt': 'flask==2.0.0\n    # via -r requirements.in\nmarkupsafe==2.0.1\n    # via\n    #   flask\n    #   jinja2\nclick==8.0.0\n',
            'uv.lock': '[[package]]\nname = "app"\nversion = "0.1.0"\nsource = { editable = "." }\ndependencies = [\n    { name = "httpx" },\n]\n\n[[package]]\nname = "httpx"\nversion = "0.27.0"\nsource = { registry = "https://pypi.org/simple" }\ndependencies = [\n    { name = "idna" },\n]\n'
        });
        const pip = dependencyGraph(root, 'requirements.txt')!;
        expect([installation(pip, 'flask'), installation(pip, 'MarkupSafe'), installation(pip, 'click')]).toEqual([{ direct: true }, { direct: false, via: ['flask'] }, { direct: true }]);
        const uv = dependencyGraph(root, 'uv.lock')!;
        expect([installation(uv, 'httpx'), installation(uv, 'idna')]).toEqual([{ direct: true }, { direct: false, via: ['httpx'] }]);
    });

    it('names the importing files, keeps the severity of imported packages and lowers it for transitive ones', async () => {
        const { root, facts } = project();
        const r = await vulnerableDependencies(root, { osv: true }, { fetch: osv, facts });
        const find = (subject: string, rule = 'vulnerable-dependency') => r.findings.find(f => f.subject === subject && f.rule === rule)!;

        const lodash = find('lodash@4.17.20');
        expect(lodash.severity).toBe('error');
        expect(lodash.message).toContain('Reachable: imported by src/app.ts:1.');
        expect(lodash.message).toContain('The affected function(s) the advisory lists (template) are called at src/app.ts:4.');
        expect(lodash.related).toEqual([{ file: 'src/app.ts', line: 1 }]);

        const qs = find('qs@6.7.0');
        expect(qs.severity).toBe('warning');
        expect(qs.message).toContain('Only a transitive dependency (through express → body-parser → qs)');
        expect(qs.fix).toContain('It comes in through express: upgrade express, or force a fixed qs');

        const leftPad = find('left-pad@1.3.0');
        expect(leftPad.severity).toBe('warning');
        expect(leftPad.message).toContain('Declared by the project, but no source file imports left-pad');

        const malware = find('body-parser@1.19.0', 'malicious-dependency');
        expect(malware.severity).toBe('error');
        expect(malware.message).toContain('transitive dependency (through express → body-parser)');
        expect(malware.fix).toContain('(or express, which brings it in)');
    });

    it('works for Python and Go, and says when none of the affected functions is called', async () => {
        const { root, facts } = project();
        const r = await vulnerableDependencies(root, { osv: true }, { fetch: osv, facts });
        const find = (subject: string) => r.findings.find(f => f.subject === subject)!;
        expect(find('requests@2.19.0')).toMatchObject({ severity: 'warning', related: [{ file: 'py/client.py', line: 1 }] });
        expect(find('urllib3@1.24.1').severity).toBe('warning');
        expect(find('urllib3@1.24.1').message).toContain('(through requests → urllib3)');
        const text = find('golang.org/x/text@0.3.0');
        expect(text.message).toContain('imported by go/main.go:1');
        expect(text.message).toContain('None of the affected functions the advisory lists (Transform) is called by name');
        expect(find('golang.org/x/net@0.0.1')).toMatchObject({ severity: 'warning' });
        expect(find('golang.org/x/net@0.0.1').message).toMatch(/Only a transitive dependency that no source file imports/);
    });

    it('says nothing about reachability without facts of the code', async () => {
        const { root } = project();
        const r = await vulnerableDependencies(root, { osv: true }, { fetch: osv });
        expect(r.findings.find(f => f.subject === 'qs@6.7.0')).toMatchObject({ severity: 'error' });
        expect(r.findings.every(f => !/Reachable|transitive/.test(f.message))).toBe(true);
    });

    it('reads the affected functions of the advisory formats that list them', () => {
        expect(symbolsOf([{ package: { name: 'x' }, ecosystem_specific: { imports: [{ symbols: ['Client.Do', 'Parse'] }], affects: { functions: ['x::de::from_slice'] } }, database_specific: { affected_functions: ['x.load()'] } }, { package: { name: 'y' }, ecosystem_specific: { affected_functions: ['other'] } }], 'x')).toEqual(['Do', 'Parse', 'from_slice', 'load']);
    });
});
