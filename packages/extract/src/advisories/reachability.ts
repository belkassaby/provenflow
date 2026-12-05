/**
 * Whether the code can reach a vulnerable or malicious package: imported by a source file (reachable
 * at import level), declared but imported nowhere, or only a dependency of another package
 * (transitive, through which when the lockfile tells). Where an advisory lists the affected functions
 * (OSV `ecosystem_specific` / `database_specific`: Go's `imports[].symbols`, RustSec's
 * `affects.functions`, `affected_functions`), the importing files are searched for calls of them by
 * name: best effort, as a call through an alias or a re-export is not seen.
 */
import { dirname, join } from 'node:path';
import type { Facts, ImportFact, Language, Location, ModuleFact } from '../ir.js';
import type { Severity } from '../models.js';
import { normalize as pythonName, packageName, PYTHON_DISTRIBUTIONS } from '../quality/dependencies.js';
import { readSafe } from '../fixes.js';
import { dependencyGraph, installation, type DependencyGraph } from './graph.js';
import type { LockedPackage, OsvEcosystem } from './lockfiles.js';

export interface Reachability {
    /** imported: a source file imports it; declared: the project declares it but no file imports it; transitive: another package brings it in; unimported: imported nowhere, how it is installed unknown. */
    kind: 'imported' | 'declared' | 'transitive' | 'unimported';
    /** The first import of the package in each importing file. */
    imports: Location[];
    /** For a transitive package: the chain from a direct dependency, when the lockfile tells. */
    via?: string[];
    /** The affected functions the advisories list, and the calls of them found in the importing files. */
    symbols: string[];
    calls: Location[];
}

/** The parts of an advisory's `affected` entries that may list affected functions. */
export interface AffectedSymbols {
    package?: { name?: string };
    ecosystem_specific?: { imports?: Array<{ symbols?: string[] }>; affects?: { functions?: string[] }; affected_functions?: string[] };
    database_specific?: { affected_functions?: string[] };
}

const LANGUAGES: Partial<Record<OsvEcosystem, Language>> = { npm: 'typescript', PyPI: 'python', Go: 'go', 'crates.io': 'rust' };

type Matcher = (imp: ImportFact, name: string) => boolean;

const npmImports: Matcher = (imp, name) => !/^[./]/.test(imp.specifier) && packageName(imp.specifier) === name;
const pythonImports: Matcher = (imp, name) => pythonImportOf(imp.specifier, pythonName(name));
const rustImports: Matcher = (imp, name) => imp.specifier.replace(/^::/, '').split('::')[0] === name.replace(/-/g, '_');

const goImports: Matcher = (imp, name) => {
    const spec = imp.specifier.replace(/^["`]|["`]$/g, '');
    return spec === name || spec.startsWith(`${name}/`);
};

const MATCHERS: Partial<Record<OsvEcosystem, Matcher>> = { npm: npmImports, PyPI: pythonImports, Go: goImports, 'crates.io': rustImports };

/** Whether a Python import (dotted name) is of a distribution (normalised name). */
function pythonImportOf(specifier: string, dist: string): boolean {
    if (specifier.startsWith('.')) return false;
    const top = specifier.split('.')[0];
    const full = pythonName(specifier);
    return pythonName(top) === dist || PYTHON_DISTRIBUTIONS[top.toLowerCase()] === dist || full === dist || full.startsWith(`${dist}_`);
}

/** Tells the reachability of locked packages from the facts of the code (lockfile graphs read once). */
export function reachabilityOf(facts: Facts, read?: (file: string) => string | undefined): (p: LockedPackage, affected: AffectedSymbols[]) => Reachability | undefined {
    const graphs = new Map<string, DependencyGraph | undefined>();
    const graphOf = (file: string) => {
        if (!graphs.has(file)) graphs.set(file, dependencyGraph(facts.root, file, read));
        return graphs.get(file);
    };
    return (p, affected) => {
        const language = LANGUAGES[p.ecosystem];
        const dir = dirname(p.file);
        const modules = facts.modules.filter(m => m.language === language && (dir === '.' || m.file.startsWith(`${dir}/`)));
        if (!language || modules.length === 0) return undefined;
        const imports = importsOf(modules, p, MATCHERS[p.ecosystem]!);
        const symbols = symbolsOf(affected, p.name);
        const calls = imports.length && symbols.length ? callsOf(facts.root, imports, symbols) : [];
        if (imports.length) return { kind: 'imported', imports, symbols, calls };
        const graph = graphOf(p.file);
        if (!graph) return { kind: 'unimported', imports, symbols, calls };
        const how = installation(graph, p.name);
        return how.direct ? { kind: 'declared', imports, symbols, calls } : { kind: 'transitive', imports, via: how.via, symbols, calls };
    };
}

/** The first run-time import of the package in each module. */
function importsOf(modules: ModuleFact[], p: LockedPackage, matches: Matcher): Location[] {
    return modules.flatMap(m => {
        const imp = m.imports.find(i => !i.resolved && !i.typeOnly && matches(i, p.name));
        return imp ? [imp.loc] : [];
    });
}

/** The affected functions of the package the advisories list, by their last name (`Client.Do` → `Do`). */
export function symbolsOf(affected: AffectedSymbols[], name: string): string[] {
    const listed = affected
        .filter(a => !a.package?.name || a.package.name === name)
        .flatMap(a => [
            ...(a.ecosystem_specific?.imports ?? []).flatMap(i => i.symbols ?? []),
            ...(a.ecosystem_specific?.affects?.functions ?? []),
            ...(a.ecosystem_specific?.affected_functions ?? []),
            ...(a.database_specific?.affected_functions ?? [])
        ]);
    const last = listed.map(s => s.replace(/\(.*$/, '').split(/::|[.#]/).pop() ?? '').filter(s => /^[A-Za-z_$][\w$]*$/.test(s));
    return [...new Set(last)];
}

/** Calls of the symbols by name in the importing files (at most one per file and symbol). */
function callsOf(root: string, imports: Location[], symbols: string[]): Location[] {
    const call = new RegExp(`(?<![\\w$])(${symbols.map(s => s.replace(/\$/g, '\\$')).join('|')})\\s*\\(`);
    return imports.flatMap(({ file }) => {
        const lines = (readSafe(join(root, file)) ?? '').split('\n');
        const at = lines.findIndex(line => call.test(line) && !/^\s*(\/\/|#|\*)/.test(line));
        return at < 0 ? [] : [{ file, line: at + 1 }];
    });
}

const LOWER: Record<Severity, Severity> = { error: 'warning', warning: 'info', info: 'info' };

/** A transitive package that no file imports is a level less severe (not for malware, whose install scripts run anyway). */
export function reachSeverity(severity: Severity, reach: Reachability | undefined): Severity {
    return reach?.kind === 'transitive' ? LOWER[severity] : severity;
}

function list(items: string[], max = 3): string {
    const shown = items.slice(0, max).join(', ');
    return items.length > max ? `${shown} and ${items.length - max} more` : shown;
}

/** One or two sentences on how the code reaches the package. */
export function reachSentence(reach: Reachability, name: string): string {
    switch (reach.kind) {
        case 'imported':
            return `Reachable: imported by ${list(reach.imports.map(l => `${l.file}:${l.line}`))}.${symbolSentence(reach)}`;
        case 'declared':
            return `Declared by the project, but no source file imports ${name}: it runs only if a tool, a plugin or a script loads it.`;
        case 'transitive':
            return `Only a transitive dependency${reach.via ? ` (through ${[...reach.via, name].join(' → ')})` : ''} that no source file imports: it runs only through the packages that use it.`;
        default:
            return `No source file imports ${name}.`;
    }
}

function symbolSentence(reach: Reachability): string {
    if (!reach.symbols.length) return '';
    if (reach.calls.length) return ` The affected function(s) the advisory lists (${list(reach.symbols)}) are called at ${list(reach.calls.map(l => `${l.file}:${l.line}`))}.`;
    return ` None of the affected functions the advisory lists (${list(reach.symbols)}) is called by name in those files (best effort: calls through aliases are not seen).`;
}

/** What to upgrade for a transitive package: the direct dependency that brings it in. */
export function reachFix(reach: Reachability | undefined, name: string): string {
    if (reach?.kind !== 'transitive') return '';
    const through = reach.via?.[0];
    return ` ${through ? `It comes in through ${through}: upgrade ${through}, or` : 'Upgrade the package that brings it in, or'} force a fixed ${name} with your package manager (npm \`overrides\`, Yarn \`resolutions\`, a pip constraint, \`cargo update -p ${name}\`).`;
}
