/**
 * Architecture: the import graph between layers (or top-level packages).
 * The layer graph becomes a model whose transitions are "imports", so nuXmv
 * checks transitive rules: a layer only reaches the layers it may use, and
 * no layer depends on itself through others (cycles). Deep imports that
 * bypass a package's entry module (its facade) and file-level cycles are
 * found directly on the graph.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LayerConfig, ProvenflowConfig } from './config.js';
import { formatLocation, type Facts, type ImportFact, type Location } from './ir.js';
import { ModelBuilder, type ExtractedModel, type Finding } from './models.js';
import { partition } from './paradigm.js';
import type { PatternInstance } from './patterns.js';

export interface ArchitectureResult {
    models: ExtractedModel[];
    findings: Finding[];
    /** Layer -> layers it imports, with one example import each. */
    edges: Array<{ from: string; to: string; count: number; example: Location; typeOnly: boolean }>;
    facades: PatternInstance[];
}

type Edge = { from: string; to: string; count: number; example: Location; typeOnly: boolean; imports: Array<ImportFact & { file: string }> };

export function analyseArchitecture(facts: Facts, config: ProvenflowConfig): ArchitectureResult {
    const parts = partition(facts, config.layers);
    const layerOf = new Map<string, string>();
    for (const [name, part] of parts) for (const f of part.files) layerOf.set(f, name);
    const edges = layerEdges(facts, layerOf);
    const names = [...parts.keys()].filter(n => n !== '(no layer)');
    const packages = packageRoots(facts);
    const facades: PatternInstance[] = [...packages.entries].map(([root, entry]) => ({ pattern: 'facade', subject: root || '.', loc: { file: entry, line: 1 }, evidence: `entry module ${entry}` }));
    const findings = [
        ...layerViolations(edges, new Map((config.layers ?? []).map(l => [l.name, l]))),
        ...(config.packageEntries !== false ? facadeBypasses(facts, layerOf, packages) : []),
        ...fileCycles(facts, layerOf).map(importCycle)
    ];
    return { models: names.length > 1 ? [layerModel(names, edges, dynamicImportsByLayer(facts, layerOf))] : [], findings, edges: edges.map(({ imports: _imports, ...e }) => e), facades };
}

/** Layer -> layer imports (tests left out), with every offending import. */
function layerEdges(facts: Facts, layerOf: Map<string, string>): Edge[] {
    const edgeMap = new Map<string, Edge>();
    for (const m of facts.modules) {
        const from = layerOf.get(m.file);
        if (m.isTest || !from) continue;
        for (const imp of m.imports) {
            const target = imp.resolved && sourceOf(imp.resolved, layerOf);
            const to = target ? layerOf.get(target) : undefined;
            if (!to || to === from) continue;
            const edge = edgeMap.get(`${from}->${to}`) ?? { from, to, count: 0, example: imp.loc, typeOnly: true, imports: [] };
            edge.count++;
            edge.typeOnly &&= imp.typeOnly;
            edge.imports.push({ ...imp, file: m.file });
            edgeMap.set(`${from}->${to}`, edge);
        }
    }
    return [...edgeMap.values()];
}

/**
 * The layer graph as a model. Direct rules are checked on the import graph (with the offending
 * imports); the model checks what only shows transitively: a layer reaching itself again.
 */
function layerModel(names: string[], edges: Edge[], dynamic: Map<string, Array<ImportFact & { file: string }>>): ExtractedModel {
    const b = new ModelBuilder('architecture', 'architecture', 'layer dependencies');
    for (const n of names) b.state(n, true);
    b.state('end');
    for (const n of names) b.transition(n, 'end', { event: 'no further import' });
    for (const e of edges.filter(e => names.includes(e.from) && names.includes(e.to))) {
        b.transition(e.from, e.to, { event: `${e.count} import(s)${e.typeOnly ? ', types only' : ''}`, loc: e.example, text: e.imports[0]?.specifier });
    }
    addDynamicImports(b, names, dynamic);
    for (const n of names) {
        const id = b.idOf(n)!;
        b.spec('CTLSPEC', `no_cycle_${id}`, `AG (state = ${id} -> AX !(EF state = ${id}))`, {
            rule: 'layer-cycle',
            category: 'architecture',
            severity: 'error',
            message: `${n} depends on itself through other layers: the counterexample lists the import chain.`,
            fix: 'Break the cycle: move the shared code into a lower layer both can import, or invert the dependency with an interface owned by the lower layer.',
            loc: edges.find(e => e.from === n)?.example,
            fallback: 'no-return',
            states: [n]
        });
    }
    return b.build();
}

/** The value of the state a dynamic import goes to (not a layer name). */
const DYNAMIC_IMPORT = '<dynamic import>';

/** Dynamic imports (`import(name)`) of each layer, outside tests. */
function dynamicImportsByLayer(facts: Facts, layerOf: Map<string, string>): Map<string, Array<ImportFact & { file: string }>> {
    const byLayer = new Map<string, Array<ImportFact & { file: string }>>();
    for (const m of facts.modules) {
        const layer = layerOf.get(m.file);
        if (m.isTest || !layer) continue;
        for (const imp of m.dynamicImports ?? []) byLayer.set(layer, [...(byLayer.get(layer) ?? []), { ...imp, file: m.file }]);
    }
    return byLayer;
}

/**
 * A layer that imports a module chosen at run time may depend on any layer: the import goes to a
 * state whose layer is unknown, and from there to every layer. A cycle found through it is unknown,
 * not reported, and no cycle is proved absent without accounting for it.
 */
function addDynamicImports(b: ModelBuilder, names: string[], dynamic: Map<string, Array<ImportFact & { file: string }>>): void {
    const layers = [...dynamic.keys()].filter(l => names.includes(l));
    if (layers.length === 0) return;
    b.unknownState(DYNAMIC_IMPORT, 'module chosen at run time', 'imported_layer');
    for (const layer of layers) {
        const imports = dynamic.get(layer)!;
        b.transition(layer, DYNAMIC_IMPORT, { event: `${imports.length} dynamic import(s)`, loc: imports[0].loc, text: imports[0].specifier });
    }
    for (const n of [...names, 'end']) b.transition(DYNAMIC_IMPORT, n, { event: 'whichever module it loads' });
    b.notes.push(`Dynamic imports in ${layers.join(', ')} (${layers.map(l => formatLocation(dynamic.get(l)![0].loc)).join(', ')}): the layer they load is not known, so a cycle through them is neither reported nor ruled out, and the layer rules do not cover them.`);
}

/** Direct layer violations, with the offending imports. */
function layerViolations(edges: Edge[], layers: Map<string, LayerConfig>): Finding[] {
    return edges.flatMap(e => {
        const allowed = layers.get(e.from)?.mayImport;
        if (!allowed || allowed.includes(e.to)) return [];
        return [
            {
                rule: 'layer-violation',
                category: 'architecture' as const,
                severity: e.typeOnly ? ('warning' as const) : ('error' as const),
                subject: `${e.from} -> ${e.to}`,
                message: `${e.from} imports ${e.to}${e.typeOnly ? ' (types only)' : ''} in ${e.count} place(s), but may only import ${allowed.join(', ') || 'nothing'}: ${e.imports.slice(0, 3).map(i => `${i.specifier} (${formatLocation(i.loc)})`).join(', ')}.`,
                fix: `Remove these imports, or move what ${e.from} needs into ${allowed[0] ?? 'its own layer'}${e.typeOnly ? '; for types, define them in the lower layer' : ''}.`,
                loc: e.example,
                related: e.imports.slice(1, 6).map(i => i.loc),
                model: 'architecture',
                source: 'graph' as const
            }
        ];
    });
}

/** Facades: other packages are used through their entry module. */
function facadeBypasses(facts: Facts, layerOf: Map<string, string>, packages: PackageRoots): Finding[] {
    return facts.modules.flatMap(m =>
        m.imports.flatMap(imp => {
            const target = imp.resolved ? (sourceOf(imp.resolved, layerOf) ?? imp.resolved) : undefined;
            const other = target ? packages.of(target) : undefined;
            const entry = other === undefined ? undefined : packages.entries.get(other);
            if (!target || other === undefined || other === packages.of(m.file) || !entry || sameModule(target, entry) || /(^|\/)index\.[^/]+$|__init__\.py$/.test(target)) return [];
            return [
                {
                    rule: 'facade-bypassed',
                    category: 'architecture' as const,
                    severity: 'warning' as const,
                    subject: `${m.file} -> ${other}`,
                    message: `${m.file} reaches into ${other} (${imp.specifier}) instead of importing its entry module ${entry}.`,
                    fix: `Import from the package entry (${entry}); if the symbol is not exported there, export it from the entry.`,
                    loc: imp.loc,
                    source: 'graph' as const
                }
            ];
        })
    );
}

function importCycle(cycle: string[]): Finding {
    return {
        rule: 'import-cycle',
        category: 'architecture',
        severity: 'warning',
        subject: cycle[0],
        message: `Import cycle between ${cycle.length} files: ${cycle.join(' -> ')} -> ${cycle[0]}.`,
        fix: 'Move what the files share into a new module both import, or make one of the imports type-only.',
        loc: { file: cycle[0], line: 1 },
        source: 'graph'
    };
}

/** Compiled output (out/x.d.ts, dist/x.js) maps back to the source file it came from. */
function sourceOf(resolved: string, known: Map<string, string>): string | undefined {
    if (known.has(resolved)) return resolved;
    const candidates = [resolved.replace(/\/(out|dist|build|lib)\//, '/src/').replace(/\.d\.ts$|\.js$/, '.ts'), resolved.replace(/\.js$/, '.ts'), resolved.replace(/\.d\.ts$/, '.ts')];
    return candidates.find(c => known.has(c));
}

function sameModule(a: string, b: string): boolean {
    const strip = (s: string) => s.replace(/\.(d\.ts|ts|tsx|js|mjs|py)$/, '').replace(/\/(out|dist|build|lib)\//, '/src/');
    return strip(a) === strip(b);
}

/** Package folders of a code base and the entry module (facade) of each. */
export interface PackageRoots {
    /** Package folder -> its entry module. */
    entries: Map<string, string>;
    /** The innermost package folder holding a file. */
    of: (file: string) => string | undefined;
    /** Whether a file of package `from` imports package `to` (tests left out). */
    uses: (from: string, to: string) => boolean;
}

/** Package folders (with a package.json, or a top-level __init__.py) and their entry module. */
export function packageRoots(facts: Facts): PackageRoots {
    const entries = new Map<string, string>();
    const names = new Map<string, string>();
    const roots: string[] = [];
    for (const dir of folders(facts.files)) {
        const pkg = join(facts.root, dir, 'package.json');
        if (existsSync(pkg)) {
            roots.push(dir);
            const json = readPackageJson(pkg);
            const entry = json ? entryModule(dir, json, facts.files) : undefined;
            if (entry) entries.set(dir, entry);
            if (typeof json?.name === 'string') names.set(json.name, dir);
        } else if (existsSync(join(facts.root, dir, '__init__.py')) && !existsSync(join(facts.root, dirname(dir), '__init__.py'))) {
            roots.push(dir);
            entries.set(dir, `${dir}/__init__.py`);
        }
    }
    roots.sort((a, b) => b.length - a.length);
    const of = (file: string) => roots.find(r => file.startsWith(`${r}/`));
    const used = packageImports(facts, of, names);
    return { entries, of, uses: (from, to) => used.has(`${from}\0${to}`) };
}

/** Every folder holding a file, at any depth. */
function folders(files: string[]): Set<string> {
    const dirs = new Set<string>();
    for (const f of files) {
        for (let dir = dirname(f); dir && dir !== '.'; dir = dirname(dir)) dirs.add(dir);
    }
    return dirs;
}

/** The fields of a package.json read here, as found: any of them may hold something other than a string. */
type PackageJson = { name?: unknown; main?: unknown; types?: unknown };

function readPackageJson(path: string): PackageJson | undefined {
    try {
        const json: unknown = JSON.parse(readFileSync(path, 'utf8'));
        return json && typeof json === 'object' ? (json as PackageJson) : undefined;
    } catch {
        return undefined; // unreadable package.json: no entry
    }
}

/**
 * The entry module of a package among the files analysed: `types`, then `main`, each as declared
 * (a JavaScript package), then mapped from compiled output to its source (out/index.js -> src/index.ts);
 * without either, src/index.ts. Values that are not strings are ignored.
 */
function entryModule(dir: string, json: PackageJson, files: string[]): string | undefined {
    const declared = [json.types, json.main].filter((v): v is string => typeof v === 'string' && v.length > 0).map(v => v.replace(/^\.\//, ''));
    const candidates = declared.length ? declared.flatMap(v => [v, v.replace(/^(out|dist|build|lib)\//, 'src/').replace(/\.d\.ts$|\.js$/, '.ts')]) : ['src/index.ts'];
    return candidates.map(c => `${dir}/${c}`).find(c => files.includes(c));
}

/** Package -> package imports (`from\0to`), by resolved file or by package name. */
function packageImports(facts: Facts, of: (file: string) => string | undefined, names: Map<string, string>): Set<string> {
    const known = new Map(facts.files.map(f => [f, f]));
    const byName = (specifier: string) => names.get(specifier) ?? names.get(specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/'));
    const used = new Set<string>();
    for (const m of facts.modules) {
        const from = of(m.file);
        if (m.isTest || from === undefined) continue;
        for (const imp of m.imports) {
            const target = imp.resolved ? of(sourceOf(imp.resolved, known) ?? imp.resolved) : undefined;
            const to = target ?? byName(imp.specifier);
            if (to !== undefined && to !== from) used.add(`${from}\0${to}`);
        }
    }
    return used;
}

/** Strongly connected components of the file import graph (value imports only). */
function fileCycles(facts: Facts, known: Map<string, string>): string[][] {
    const graph = new Map<string, string[]>();
    for (const m of facts.modules) {
        if (m.isTest) continue;
        graph.set(m.file, m.imports.filter(i => i.resolved && !i.typeOnly).map(i => sourceOf(i.resolved!, known) ?? i.resolved!).filter(f => f !== m.file));
    }
    let index = 0;
    const indices = new Map<string, number>();
    const low = new Map<string, number>();
    const stack: string[] = [];
    const onStack = new Set<string>();
    const cycles: string[][] = [];
    const strongConnect = (v: string) => {
        indices.set(v, index);
        low.set(v, index++);
        stack.push(v);
        onStack.add(v);
        for (const w of graph.get(v) ?? []) {
            if (!graph.has(w)) continue;
            if (!indices.has(w)) {
                strongConnect(w);
                low.set(v, Math.min(low.get(v)!, low.get(w)!));
            } else if (onStack.has(w)) {
                low.set(v, Math.min(low.get(v)!, indices.get(w)!));
            }
        }
        if (low.get(v) === indices.get(v)) {
            const component: string[] = [];
            let w: string;
            do {
                w = stack.pop()!;
                onStack.delete(w);
                component.push(w);
            } while (w !== v);
            if (component.length > 1) cycles.push(component.reverse());
        }
    };
    for (const v of graph.keys()) if (!indices.has(v)) strongConnect(v);
    return cycles;
}
