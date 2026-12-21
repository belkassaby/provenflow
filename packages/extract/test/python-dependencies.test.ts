import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Facts, ImportFact } from '../src/ir.js';
import { extractProject } from '../src/index.js';
import { dependencyFindings, scriptDependencies } from '../src/quality/dependencies.js';
import { findTool } from '../src/tools/process.js';

const folders: string[] = [];
afterEach(() => {
    for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});

/** A project on disk with these files. */
function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'pflow-pydeps-'));
    folders.push(root);
    for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
    }
    return root;
}

const imp = (file: string, specifier: string, line = 1): ImportFact => ({ specifier, loc: { file, line }, typeOnly: false });

/** The facts the Python front end gives for these imports, by file. */
function facts(root: string, imports: Record<string, string[]>): Facts {
    const files = Object.keys(imports);
    const modules = files.map(file => ({ file, language: 'python', lines: 10, imports: imports[file].map((s, i) => imp(file, s, i + 1)) }));
    return { root, files, modules } as unknown as Facts;
}

const findings = (root: string, imports: Record<string, string[]>) => dependencyFindings(facts(root, imports), () => false);
const summary = (root: string, imports: Record<string, string[]>) => findings(root, imports).map(f => [f.rule, f.severity, f.subject]);

/** The script of sci-image-visualizer that made the check report three real packages as invented. */
const OME_ZARR_SCRIPT = `"""Writes OME-Zarr label fixtures.

    uv run --no-project --with 'ome-zarr<0.10' --with 'zarr<3' python make_ome_zarr_labels.py v04
"""
import numpy as np
import zarr
from ome_zarr.io import parse_url
`;

const pep723 = (...deps: string[]) => `# /// script\n# requires-python = ">=3.10"\n# dependencies = [\n${deps.map(d => `#   "${d}",`).join('\n')}\n# ]\n# ///\n`;

describe('PEP 723 inline script metadata', () => {
    it('reads the names of the script block, without versions, extras or markers', () => {
        expect(scriptDependencies(pep723('ome-zarr<0.10', 'zarr<3', "requests[socks]>=2; python_version < '3.11'", 'numpy'))).toEqual(['ome-zarr', 'zarr', 'requests', 'numpy']);
        expect(scriptDependencies('# /// script\n# requires-python = ">=3.11"\n# ///\nimport sys\n')).toEqual([]);
        expect(scriptDependencies('import numpy\n')).toBeUndefined();
        expect(scriptDependencies('# /// pyproject\n# dependencies = ["numpy"]\n# ///\n')).toBeUndefined();
        // Two script blocks are an error in the specification: neither is used.
        expect(scriptDependencies(`${pep723('numpy')}\n${pep723('zarr')}`)).toBeUndefined();
    });

    it('finds nothing when the block declares every import', () => {
        const root = project({ 'src/fixtures/make_labels.py': pep723('numpy', 'zarr<3', 'ome-zarr<0.10') + OME_ZARR_SCRIPT });
        expect(findings(root, { 'src/fixtures/make_labels.py': ['numpy', 'zarr', 'ome_zarr.io'] })).toEqual([]);
    });

    it('names the script itself as the manifest of an import its block misses', () => {
        const root = project({ 'tools/fetch.py': pep723('numpy') + 'import numpy\nimport zarr\n', 'requirements.txt': 'zarr\n' });
        const [f, ...rest] = findings(root, { 'tools/fetch.py': ['numpy', 'zarr'] });
        expect(rest).toEqual([]);
        expect(f).toMatchObject({ rule: 'unknown-dependency', severity: 'error', subject: 'zarr' });
        expect(f.message).toContain('not declared in tools/fetch.py');
        expect(f.fix).toContain('declare it in tools/fetch.py');
    });

    it('maps import names to their distributions', () => {
        const root = project({ 'a.py': pep723('PyYAML', 'Pillow', 'scikit-learn', 'python-dateutil') });
        expect(findings(root, { 'a.py': ['yaml', 'PIL.Image', 'sklearn.linear_model', 'dateutil.parser'] })).toEqual([]);
    });
});

describe('the manifest nearest to a Python file', () => {
    const TOOLS = '[project]\nname = "tools"\ndependencies = [\n  "numpy>=2",\n  "requests[socks]",\n  "zarr",\n]\n';

    it('reads a manifest above the file but below the project root', () => {
        const root = project({ 'tools/pyproject.toml': TOOLS, 'tools/sub/run.py': '' });
        expect(findings(root, { 'tools/sub/run.py': ['numpy', 'zarr', 'requests'] })).toEqual([]);
    });

    it('prefers the nearest manifest to the one at the root', () => {
        const root = project({ 'pyproject.toml': '[project]\nname = "app"\ndependencies = ["flask"]\n', 'tools/pyproject.toml': TOOLS, 'tools/sub/run.py': '' });
        expect(findings(root, { 'tools/sub/run.py': ['numpy', 'zarr', 'requests'] })).toEqual([]);
        const [f] = findings(root, { 'tools/sub/run.py': ['pandas'] });
        expect(f.message).toContain('not declared in tools/pyproject.toml');
    });

    it('reports an import the nearest manifest misses, and one its lockfile installs as undeclared', () => {
        const lock = '[[package]]\nname = "tools"\nversion = "0.1.0"\nsource = { editable = "." }\n\n[[package]]\nname = "urllib3"\nversion = "2.2.0"\nsource = { registry = "https://pypi.org/simple" }\n';
        const root = project({ 'tools/pyproject.toml': TOOLS, 'tools/uv.lock': lock, 'tools/run.py': '' });
        const found = findings(root, { 'tools/run.py': ['urllib3', 'requestz'] });
        expect(found.map(f => [f.rule, f.severity, f.subject])).toEqual([
            ['undeclared-dependency', 'warning', 'urllib3'],
            ['unknown-dependency', 'error', 'requestz']
        ]);
        expect(found[0].message).toContain('installed by tools/uv.lock but not declared in tools/pyproject.toml');
        expect(found[1].message).toContain('not declared in tools/pyproject.toml nor locked in tools/uv.lock');
    });

    it('does not take a pyproject.toml that only configures tools for a manifest', () => {
        const root = project({ 'pyproject.toml': '[tool.ruff]\nline-length = 100\n', 'scripts/plot.py': '' });
        expect(summary(root, { 'scripts/plot.py': ['matplotlib'] })).toEqual([['undeclared-script-dependencies', 'info', 'scripts/plot.py']]);
    });
});

describe('a Python file that declares no dependencies', () => {
    it('gets one note, with a PEP 723 block to add, and no warning', () => {
        const root = project({ 'package.json': '{"name": "viewer", "dependencies": {}}', 'src/lib/fixtures/make_ome_zarr_labels.py': OME_ZARR_SCRIPT });
        const found = findings(root, { 'src/lib/fixtures/make_ome_zarr_labels.py': ['numpy', 'zarr', 'ome_zarr.io'] });
        expect(found).toHaveLength(1);
        expect(found[0]).toMatchObject({ rule: 'undeclared-script-dependencies', category: 'dependencies', severity: 'info', subject: 'src/lib/fixtures/make_ome_zarr_labels.py', loc: { line: 1 } });
        expect(found[0].message).toMatch(/imports numpy, zarr, ome_zarr but declares no dependencies/);
        expect(found[0].fix).toContain('# /// script\n# dependencies = [\n#   "numpy",\n#   "zarr",\n#   "ome-zarr",\n# ]\n# ///');
    });

    it('reports nothing for the standard library and relative imports', () => {
        const root = project({ 'scripts/clean.py': '', 'scripts/helpers.py': '' });
        expect(findings(root, { 'scripts/clean.py': ['os.path', 'json', 'tomllib', '__future__', '.helpers', '..shared.io', 'helpers'], 'scripts/helpers.py': [] })).toEqual([]);
    });
});

describe('the same answer on every machine', () => {
    /** A python3 that says every module is installed, and leaves a mark when it runs. */
    function fakePython(dir: string): string {
        mkdirSync(dir, { recursive: true });
        const mark = join(dir, 'ran');
        writeFileSync(join(dir, 'python3'), `#!/bin/sh\ntouch '${mark}'\necho '{"numpy": "installed", "zarr": "installed", "ome_zarr": "installed", "urllib3": "installed", "requestz": "installed"}'\n`);
        chmodSync(join(dir, 'python3'), 0o755);
        return mark;
    }

    it.skipIf(process.platform === 'win32')('gives the same findings whichever python3 is on the PATH, or none, and never runs it', () => {
        const root = project({
            'scripts/make.py': OME_ZARR_SCRIPT,
            'tools/pyproject.toml': '[project]\nname = "t"\ndependencies = ["numpy"]\n',
            'tools/run.py': '',
            'tools/uv.lock': '[[package]]\nname = "urllib3"\nversion = "2.2.0"\nsource = { registry = "https://pypi.org/simple" }\n'
        });
        const imports = { 'scripts/make.py': ['numpy', 'zarr', 'ome_zarr'], 'tools/run.py': ['numpy', 'urllib3', 'requestz', 'os'] };
        const path = process.env['PATH'];
        const fake = join(root, 'bin');
        const mark = fakePython(fake);
        try {
            const withSystem = findings(root, imports);
            process.env['PATH'] = fake;
            const withFake = findings(root, imports);
            process.env['PATH'] = join(root, 'empty');
            const withNone = findings(root, imports);
            expect(withFake).toEqual(withSystem);
            expect(withNone).toEqual(withSystem);
            expect(existsSync(mark)).toBe(false);
            expect(withSystem.map(f => [f.rule, f.subject])).toEqual([
                ['undeclared-dependency', 'urllib3'],
                ['unknown-dependency', 'requestz'],
                ['undeclared-script-dependencies', 'scripts/make.py']
            ]);
        } finally {
            process.env['PATH'] = path;
        }
    });
});

describe.skipIf(!findTool('python3'))('a TypeScript project with a Python fixture script (needs python3)', () => {
    it('notes the script instead of calling its packages invented, and accepts a PEP 723 block', async () => {
        const root = project({
            'package.json': '{"name": "viewer", "dependencies": {}}',
            'src/lib/region-import/fixtures/make_ome_zarr_labels.py': OME_ZARR_SCRIPT,
            'src/lib/region-import/fixtures/make_with_block.py': pep723('numpy', 'zarr<3', 'ome-zarr<0.10') + OME_ZARR_SCRIPT
        });
        const result = await extractProject(root, { analyzers: false, confirm: false });
        const dependencies = result.findings.filter(f => f.category === 'dependencies');
        expect(dependencies.map(f => [f.rule, f.severity, f.subject])).toEqual([['undeclared-script-dependencies', 'info', 'src/lib/region-import/fixtures/make_ome_zarr_labels.py']]);
    });
});
