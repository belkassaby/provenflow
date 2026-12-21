/**
 * Dependencies that exist: every package a file imports must be declared in the manifest that
 * governs it. An import of a package that is not may be a hallucinated name (LLMs invent package
 * names, and attackers register them: "slopsquatting"); one that is installed but not declared only
 * works by accident (a transitive or hoisted dependency).
 *
 * TypeScript/JavaScript: package.json (dependencies of every kind, workspace packages, tsconfig path
 * aliases, Node built-ins) and node_modules. Python: the file's PEP 723 block, or the nearest
 * requirements*.txt, pyproject.toml, setup.cfg/setup.py or Pipfile and the lockfile beside it, with a
 * fixed list of the standard library: never the python3 on the PATH, so the answer is the same on
 * every machine. Go: go.mod.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join } from 'node:path';
import { lockedNames } from '../advisories/lockfiles.js';
import type { Facts, ImportFact } from '../ir.js';
import type { Finding } from '../models.js';
import { PYTHON_STDLIB } from './python-stdlib.js';

interface Problem {
    file: string;
    imp: ImportFact;
    pkg: string;
    kind: 'unknown' | 'undeclared';
    manifest: string;
    certain: boolean;
    /** Why an unknown package is a problem, when not "not declared in the manifest and not installed: the import fails". */
    unknownBecause?: string;
    /** The lockfile that installs an undeclared package, when that is how it is known to be installed. */
    installedBy?: string;
}

export function dependencyFindings(facts: Facts, skip: (file: string) => boolean): Finding[] {
    const python = pythonFindings(facts, skip);
    const problems = [...javascriptProblems(facts, skip), ...python.problems, ...goProblems(facts, skip)];
    const seen = new Set<string>();
    const findings: Finding[] = [];
    for (const p of problems) {
        const key = `${p.file}|${p.pkg}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(p.kind === 'unknown' ? unknownFinding(p) : undeclaredFinding(p));
    }
    return [...findings, ...python.notes];
}

function unknownFinding(p: Problem): Finding {
    const because = p.unknownBecause ?? `not declared in ${p.manifest} and not installed: the import fails`;
    return {
        rule: 'unknown-dependency',
        category: 'dependencies',
        severity: p.certain ? 'error' : 'warning',
        subject: p.pkg,
        message: `${p.file} imports ${p.pkg}, which is ${because}, and the name may have been invented (LLMs suggest packages that do not exist, and such names get registered by attackers).`,
        fix: `Check that ${p.pkg} is the package you mean and exists in its registry before installing it; then declare it in ${p.manifest} and commit the lockfile. Otherwise use the module the project already has for this.`,
        loc: p.imp.loc,
        source: 'analysis'
    };
}

function undeclaredFinding(p: Problem): Finding {
    const installed = p.installedBy ? `installed by ${p.installedBy}` : 'installed';
    return {
        rule: 'undeclared-dependency',
        category: 'dependencies',
        severity: 'warning',
        subject: p.pkg,
        message: `${p.file} imports ${p.pkg}, which is ${installed} but not declared in ${p.manifest}: it only works because another dependency brings it in.`,
        fix: `Declare ${p.pkg} in ${p.manifest} (with the version you use).`,
        loc: p.imp.loc,
        source: 'analysis'
    };
}

// ------------------------------------------------------------------ JavaScript / TypeScript

const BUILTINS = new Set(builtinModules.flatMap(m => [m, m.split('/')[0]]));

export function packageName(spec: string): string {
    const parts = spec.split('/');
    return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function readJson<T>(path: string): T | undefined {
    try {
        return JSON.parse(readFileSync(path, 'utf8')) as T;
    } catch {
        return undefined;
    }
}

interface PackageJson {
    name?: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
}

/** The folders from a file's folder up to the project root. */
function dirsOf(file: string): string[] {
    const out: string[] = [];
    for (let dir = dirname(file); ; dir = dirname(dir)) {
        out.push(dir);
        if (dir === '.' || dir === '' || dir === '/') return out;
    }
}

const DEPENDENCY_KINDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** What the JavaScript/TypeScript side of a project declares: manifests, its own packages, path aliases, ambient modules. */
class JavascriptProject {
    private readonly manifests = new Map<string, PackageJson | undefined>();
    readonly local = new Set<string>();
    readonly aliases: string[] = [];
    readonly ambient = new Set<string>();

    constructor(private readonly root: string, files: string[]) {
        const dirs = new Set(files.flatMap(dirsOf));
        for (const d of dirs) {
            const name = this.manifest(d)?.name;
            if (name) this.local.add(name);
            this.aliases.push(...pathAliases(root, d));
        }
        for (const f of files.filter(f => f.endsWith('.d.ts'))) for (const m of (readText(join(root, f)) ?? '').matchAll(/declare\s+module\s+['"]([^'"]+)['"]/g)) this.ambient.add(m[1]);
    }

    manifest(dir: string): PackageJson | undefined {
        if (!this.manifests.has(dir)) this.manifests.set(dir, readJson<PackageJson>(join(this.root, dir, 'package.json')));
        return this.manifests.get(dir);
    }

    /** Whether an import needs a declared package: not relative, built in, aliased, ambient or the project's own. */
    external(spec: string): string | undefined {
        if (/^[./~#]/.test(spec) || spec.startsWith('@/') || spec.includes(':') || spec.includes('$') || BUILTINS.has(spec)) return undefined;
        if (this.aliases.some(a => a && spec.startsWith(a)) || this.ambient.has(spec)) return undefined;
        const pkg = packageName(spec);
        return this.local.has(pkg) || BUILTINS.has(pkg) ? undefined : pkg;
    }

    declares(dir: string, pkg: string): boolean {
        const json = this.manifest(dir);
        const types = `@types/${pkg.replace(/^@/, '').replace('/', '__')}`;
        return !!json && DEPENDENCY_KINDS.some(kind => !!json[kind] && (pkg in json[kind]! || types in json[kind]!));
    }
}

function pathAliases(root: string, dir: string): string[] {
    return ['tsconfig.json', 'tsconfig.app.json', 'tsconfig.base.json', 'jsconfig.json'].flatMap(name => Object.keys(readJson<{ compilerOptions?: { paths?: Record<string, string[]> } }>(join(root, dir, name))?.compilerOptions?.paths ?? {}).map(k => k.replace(/\*$/, '')));
}

function readText(path: string): string | undefined {
    try {
        return readFileSync(path, 'utf8');
    } catch {
        return undefined;
    }
}

function javascriptProblems(facts: Facts, skip: (file: string) => boolean): Problem[] {
    const modules = facts.modules.filter(m => m.language === 'typescript' && !skip(m.file));
    if (modules.length === 0) return [];
    const project = new JavascriptProject(facts.root, facts.files);
    return modules.flatMap(m => m.imports.flatMap(imp => javascriptProblem(project, facts.root, m.file, imp)));
}

/** The problem with one import, if any: a package neither declared nor installed, or installed but not declared. */
function javascriptProblem(project: JavascriptProject, root: string, file: string, imp: ImportFact): Problem[] {
    const pkg = imp.resolved ? undefined : project.external(imp.specifier);
    const dirs = dirsOf(file);
    if (!pkg || dirs.some(d => project.declares(d, pkg))) return [];
    const installed = dirs.some(d => existsSync(join(root, d, 'node_modules', pkg)));
    const nearest = dirs.find(d => project.manifest(d));
    const manifest = nearest !== undefined ? join(nearest === '.' ? '' : nearest, 'package.json') : 'package.json';
    return [{ file, imp, pkg, kind: installed ? 'undeclared' : 'unknown', manifest, certain: nearest !== undefined }];
}

// ------------------------------------------------------------------------------- Python

/** Import names whose distribution is named differently. */
export const PYTHON_DISTRIBUTIONS: Record<string, string> = {
    yaml: 'pyyaml',
    cv2: 'opencv_python',
    pil: 'pillow',
    sklearn: 'scikit_learn',
    bs4: 'beautifulsoup4',
    dateutil: 'python_dateutil',
    attr: 'attrs',
    dotenv: 'python_dotenv',
    jwt: 'pyjwt',
    serial: 'pyserial',
    usb: 'pyusb',
    magic: 'python_magic',
    google: 'google',
    opentelemetry: 'opentelemetry',
    git: 'gitpython',
    docx: 'python_docx',
    pptx: 'python_pptx',
    fitz: 'pymupdf',
    crypto: 'pycryptodome',
    mpl_toolkits: 'matplotlib',
    pkg_resources: 'setuptools',
    typing_extensions: 'typing_extensions'
};

/** A distribution or import name compared as PEP 503 does (case and runs of `-`, `_`, `.` ignored). */
export const normalize = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '_');

/** The distribution an import name most likely comes from, as PEP 503 writes it (`ome_zarr` → `ome-zarr`, `yaml` → `pyyaml`). */
function distributionOf(top: string): string {
    return (PYTHON_DISTRIBUTIONS[top.toLowerCase()] ?? normalize(top)).replace(/_/g, '-');
}

/** The dependencies of one Python file: from its PEP 723 block, or from the nearest manifest. */
interface PythonManifest {
    /** The file that declares them, relative to the analysed folder: the script itself, or a manifest. */
    file: string;
    declared: Set<string>;
    /** The lockfile next to the manifest (uv.lock, poetry.lock, pdm.lock), and what it installs. */
    lockfile?: string;
    locked: Set<string>;
}

const PYTHON_LOCKFILES = ['uv.lock', 'poetry.lock', 'pdm.lock'];

/** Distribution names in the Python manifests of a folder, and the first manifest found. */
export function pythonDeclared(dir: string): { declared: Set<string>; manifest?: string } {
    const declared = new Set<string>();
    const manifests: string[] = [];
    const add = (file: string, names: string[]) => {
        manifests.push(file);
        for (const n of names) declared.add(normalize(n));
    };
    for (const f of safeList(dir).filter(f => /^requirements.*\.(txt|in)$/.test(f)).sort()) add(f, requirementNames(readText(join(dir, f)) ?? ''));
    const pyproject = readText(join(dir, 'pyproject.toml'));
    // A pyproject.toml that only configures tools (ruff, black, mypy) declares no dependencies.
    if (pyproject && /^\[(?:project|dependency-groups|tool\.(?:poetry|uv|pdm))(?:\.[\w-]+)*\]/m.test(pyproject)) add('pyproject.toml', pyprojectNames(pyproject));
    for (const f of ['setup.cfg', 'setup.py', 'Pipfile']) {
        const text = readText(join(dir, f));
        if (text && (f !== 'setup.cfg' || /install_requires/.test(text))) add(f, [...text.matchAll(/^\s*["']?([A-Za-z0-9][\w.-]*)\s*(?:[<>=~!;\[]|["']|$)/gm)].map(m => m[1]));
    }
    return { declared, manifest: manifests[0] };
}

function safeList(dir: string): string[] {
    try {
        return readdirSync(dir);
    } catch {
        return [];
    }
}

function requirementNames(text: string): string[] {
    return text.split('\n').flatMap(line => {
        const m = /^\s*([A-Za-z0-9][\w.-]*)/.exec(line);
        return m && !line.trim().startsWith('-') ? [m[1]] : [];
    });
}

/** A TOML array of strings, comments and trailing commas allowed: the strings stay whole, so `]` in `requests[socks]` does not end it. */
const TOML_STRINGS = String.raw`\[((?:\s*(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*')\s*,?|\s*#[^\n]*)*)\s*\]`;

/** The strings of such an array. */
function tomlStrings(body: string): string[] {
    return [...body.matchAll(/"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'/g)].map(m => m[1] ?? m[2]);
}

/** The distribution name of a PEP 508 requirement (`ome-zarr<0.10`, `requests[socks]; python_version<"3.11"`). */
function pep508Name(requirement: string): string[] {
    const m = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/.exec(requirement);
    return m ? [m[1]] : [];
}

function pyprojectNames(text: string): string[] {
    const names: string[] = [];
    for (const block of text.matchAll(new RegExp(String.raw`(?:dependencies|requires|dev)\s*=\s*` + TOML_STRINGS, 'g'))) names.push(...tomlStrings(block[1]).flatMap(pep508Name));
    for (const table of text.matchAll(/\[tool\.poetry\.(?:(?:dev-)?dependencies|group\.\w+\.dependencies)\]([\s\S]*?)(?=\n\[|$)/g)) names.push(...[...table[1].matchAll(/^\s*([A-Za-z0-9][\w.-]*)\s*=/gm)].map(m => m[1]));
    return names;
}

/** The `script` block of PEP 723 inline script metadata (`# /// script` ... `# ///`). */
const PEP723_BLOCK = /^# \/\/\/ ([a-zA-Z0-9-]+)[ \t]*\r?\n((?:^#(?:| .*)\r?\n)+)^# \/\/\/[ \t]*$/gm;

/**
 * The distributions a script declares in its PEP 723 block, or undefined when it has none. As the
 * specification says, two `script` blocks are an error: no block is used then.
 */
export function scriptDependencies(text: string): string[] | undefined {
    const blocks = [...text.matchAll(PEP723_BLOCK)].filter(m => m[1] === 'script');
    if (blocks.length !== 1) return undefined;
    const toml = blocks[0][2]
        .split(/\r?\n/)
        .map(line => line.replace(/^# ?/, ''))
        .join('\n');
    const array = new RegExp(String.raw`^dependencies\s*=\s*` + TOML_STRINGS, 'm').exec(toml);
    return array ? tomlStrings(array[1]).flatMap(pep508Name) : [];
}

/** The manifest of a folder, if it has one, with the lockfile beside it. */
function pythonManifestAt(root: string, dir: string): PythonManifest | undefined {
    const { declared, manifest } = pythonDeclared(join(root, dir));
    if (!manifest) return undefined;
    const at = (name: string) => (dir === '.' ? name : join(dir, name));
    const lockfile = PYTHON_LOCKFILES.find(name => existsSync(join(root, dir, name)));
    const locked = new Set(lockfile ? lockedNames(readText(join(root, dir, lockfile)) ?? '').map(normalize) : []);
    return { file: at(manifest), declared, lockfile: lockfile && at(lockfile), locked };
}

/** What governs a file's imports: its own PEP 723 block first, then the nearest manifest from its folder up to the analysed folder. */
function pythonManifests(root: string): (file: string) => PythonManifest | undefined {
    const byDir = new Map<string, PythonManifest | undefined>();
    const at = (dir: string) => {
        if (!byDir.has(dir)) byDir.set(dir, pythonManifestAt(root, dir));
        return byDir.get(dir);
    };
    return file => {
        const script = scriptDependencies(readText(join(root, file)) ?? '');
        if (script) return { file, declared: new Set(script.map(normalize)), locked: new Set() };
        for (const dir of dirsOf(file)) if (at(dir)) return at(dir);
        return undefined;
    };
}

/** Whether a set of normalised distribution names has the distribution of an import name. */
function hasDistribution(names: Set<string>, top: string): boolean {
    const dist = PYTHON_DISTRIBUTIONS[top.toLowerCase()] ?? normalize(top);
    return names.has(dist) || names.has(normalize(top)) || [...names].some(d => d.startsWith(`${dist}_`));
}

interface PythonImport {
    file: string;
    imp: ImportFact;
    top: string;
}

/** Top-level Python imports that are neither the standard library nor the project's own modules. */
function externalPythonImports(facts: Facts, skip: (file: string) => boolean): PythonImport[] {
    const localTops = new Set(facts.files.filter(f => f.endsWith('.py')).flatMap(f => f.replace(/\.py$/, '').split('/')));
    const local = (top: string) => localTops.has(top) || existsSync(join(facts.root, top)) || existsSync(join(facts.root, 'src', top));
    return facts.modules
        .filter(m => m.language === 'python' && !skip(m.file))
        .flatMap(m => m.imports.filter(imp => !imp.resolved && !imp.specifier.startsWith('.') && !imp.typeOnly).map(imp => ({ file: m.file, imp, top: imp.specifier.split('.')[0] })))
        .filter(w => w.top && !PYTHON_STDLIB.has(w.top) && !local(w.top));
}

/**
 * The problems of each import against the manifest that governs its file. Nothing is asked of the
 * python3 on the PATH: what is installed is what the manifest's lockfile installs, so every machine
 * gives the same answer. A file no manifest governs gets one note instead.
 */
function pythonFindings(facts: Facts, skip: (file: string) => boolean): { problems: Problem[]; notes: Finding[] } {
    const governing = pythonManifests(facts.root);
    const byFile = new Map<string, PythonImport[]>();
    for (const w of externalPythonImports(facts, skip)) byFile.set(w.file, [...(byFile.get(w.file) ?? []), w]);
    const problems: Problem[] = [];
    const notes: Finding[] = [];
    for (const [file, imports] of byFile) {
        const manifest = governing(file);
        if (manifest) problems.push(...imports.flatMap(w => pythonProblem(manifest, w)));
        else notes.push(undeclaredScriptNote(file, imports));
    }
    return { problems, notes };
}

function pythonProblem(manifest: PythonManifest, w: PythonImport): Problem[] {
    if (hasDistribution(manifest.declared, w.top)) return [];
    const base = { file: w.file, imp: w.imp, pkg: w.top, manifest: manifest.file, certain: true };
    if (manifest.lockfile && hasDistribution(manifest.locked, w.top)) return [{ ...base, kind: 'undeclared', installedBy: manifest.lockfile }];
    const lock = manifest.lockfile ? ` nor locked in ${manifest.lockfile}` : '';
    return [{ ...base, kind: 'unknown', unknownBecause: `not declared in ${manifest.file}${lock}: the import fails wherever only the declared dependencies are installed` }];
}

/** One note for a file that imports packages but that no PEP 723 block nor manifest governs. */
function undeclaredScriptNote(file: string, imports: PythonImport[]): Finding {
    const tops = [...new Set(imports.map(w => w.top))];
    const block = ['# /// script', '# dependencies = [', ...[...new Set(tops.map(distributionOf))].map(d => `#   "${d}",`), '# ]', '# ///'].join('\n');
    return {
        rule: 'undeclared-script-dependencies',
        category: 'dependencies',
        severity: 'info',
        subject: file,
        message: `${file} imports ${tops.join(', ')} but declares no dependencies: it has no PEP 723 block, and there is no requirements*.txt, pyproject.toml, setup.cfg, setup.py or Pipfile from its folder up to the project root, so whether these packages exist is not checked.`,
        fix: `Declare them in a PEP 723 block at the top of ${file}, which uv run, pipx run and hatch run install from (check each name and add the versions you use):\n${block}\nor in a requirements.txt or pyproject.toml beside it.`,
        loc: imports[0].imp.loc,
        source: 'analysis'
    };
}

// ----------------------------------------------------------------------------------- Go

interface GoModule {
    dir: string;
    module: string;
    requires: string[];
}

function readGoMod(root: string, dir: string): GoModule | undefined {
    const text = readText(join(root, dir, 'go.mod'));
    if (text === undefined) return undefined;
    return { dir, module: /^module\s+(\S+)/m.exec(text)?.[1] ?? '', requires: [...text.matchAll(/^\s*(?:require\s+)?([\w.-]+\.[\w./-]+)\s+v[\w.+-]+/gm)].map(m => m[1]) };
}

/** Whether a Go import is the standard library, the module itself, or a required module. */
function goKnows(mod: GoModule, spec: string): boolean {
    if (!spec.split('/')[0].includes('.')) return true; // standard library
    if (mod.module && (spec === mod.module || spec.startsWith(`${mod.module}/`))) return true;
    return mod.requires.some(r => spec === r || spec.startsWith(`${r}/`));
}

function goProblems(facts: Facts, skip: (file: string) => boolean): Problem[] {
    const mods = new Map<string, GoModule | undefined>();
    const modOf = (file: string) => {
        for (const dir of dirsOf(file)) {
            if (!mods.has(dir)) mods.set(dir, readGoMod(facts.root, dir));
            if (mods.get(dir)) return mods.get(dir);
        }
        return undefined;
    };
    return facts.modules
        .filter(m => m.language === 'go' && !skip(m.file))
        .flatMap(m => {
            const mod = modOf(m.file);
            if (!mod) return [];
            return m.imports
                .map(imp => ({ imp, spec: imp.specifier.replace(/^["`]|["`]$/g, '') }))
                .filter(({ imp, spec }) => !imp.resolved && !goKnows(mod, spec))
                .map(({ imp, spec }): Problem => ({ file: m.file, imp, pkg: spec, kind: 'unknown', manifest: join(mod.dir === '.' ? '' : mod.dir, 'go.mod'), certain: true }));
        });
}
