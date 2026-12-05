/**
 * How each locked package came to be installed: declared by the project itself (a direct dependency)
 * or brought in by another package (transitive), and through which packages, as far as the lockfile
 * tells. package-lock.json, poetry.lock, uv.lock and Cargo.lock record who depends on whom;
 * requirements.txt does through pip-compile's `# via` comments; go.mod marks `// indirect` modules.
 */
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { normalize as pythonName, pythonDeclared } from '../quality/dependencies.js';

export interface DependencyGraph {
    /** The names the project declares itself, as `key` gives them. */
    direct: Set<string>;
    /** For each package, the packages that depend on it. */
    parents: Map<string, Set<string>>;
    /** The form names are compared in (PyPI names are case- and separator-insensitive). */
    key: (name: string) => string;
}

export interface Installation {
    direct: boolean;
    /** For a transitive package: the chain from a direct dependency down to (not including) the package, when known. */
    via?: string[];
}

const same = (name: string) => name;

type GraphReader = (text: string, dir: string) => DependencyGraph | undefined;

const GRAPH_READERS: Array<{ test: (name: string) => boolean; read: GraphReader }> = [
    { test: n => n === 'package-lock.json' || n === 'npm-shrinkwrap.json', read: npmGraph },
    { test: n => n === 'poetry.lock' || n === 'uv.lock', read: pythonLockGraph },
    { test: n => n === 'Cargo.lock', read: cargoGraph },
    { test: n => /^requirements.*\.txt$/.test(n), read: requirementsGraph },
    { test: n => n === 'go.mod', read: goGraph }
];

/** The dependency graph of a lockfile (relative to the root), or undefined when it does not say how packages were installed. */
export function dependencyGraph(root: string, file: string, read?: (file: string) => string | undefined): DependencyGraph | undefined {
    const reader = GRAPH_READERS.find(r => r.test(basename(file)));
    if (!reader) return undefined;
    try {
        return reader.read(read ? (read(file) ?? '') : readFileSync(join(root, file), 'utf8'), join(root, dirname(file)));
    } catch {
        return undefined;
    }
}

/** Whether a package is direct, and otherwise the shortest chain of packages from a direct dependency to it. */
export function installation(graph: DependencyGraph, name: string): Installation {
    const start = graph.key(name);
    if (graph.direct.has(start)) return { direct: true };
    const seen = new Set([start]);
    let frontier: string[][] = [[start]];
    while (frontier.length) {
        const next: string[][] = [];
        for (const path of frontier) {
            for (const parent of graph.parents.get(path[0]) ?? []) {
                if (graph.direct.has(parent)) return { direct: false, via: [parent, ...path.slice(0, -1)] };
                if (!seen.has(parent)) next.push([parent, ...path]);
                seen.add(parent);
            }
        }
        frontier = next;
    }
    return { direct: false };
}

function addParent(graph: DependencyGraph, child: string, parent: string): void {
    const set = graph.parents.get(graph.key(child)) ?? new Set<string>();
    set.add(graph.key(parent));
    graph.parents.set(graph.key(child), set);
}

interface NpmGraphEntry {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
}

const NPM_KINDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

/** package-lock.json v2/v3: the root and workspace entries declare the direct dependencies; every entry its own. */
function npmGraph(text: string): DependencyGraph | undefined {
    const packages = (JSON.parse(text) as { packages?: Record<string, NpmGraphEntry> }).packages;
    if (!packages) return undefined;
    const graph: DependencyGraph = { direct: new Set(), parents: new Map(), key: same };
    for (const [path, entry] of Object.entries(packages)) {
        const at = path.lastIndexOf('node_modules/');
        const names = NPM_KINDS.flatMap(kind => Object.keys(entry[kind] ?? {}));
        if (at < 0) names.forEach(n => graph.direct.add(n));
        else names.forEach(n => addParent(graph, n, path.slice(at + 'node_modules/'.length)));
    }
    return graph;
}

/** The `[[package]]` tables of a TOML lockfile. */
function tomlBlocks(text: string): string[] {
    return text.split(/^\[\[package\]\]\s*$/m).slice(1);
}

const nameOf = (block: string) => /^name\s*=\s*"([^"]+)"/m.exec(block)?.[1];

/** poetry.lock (`[package.dependencies]` tables) and uv.lock (`dependencies = [{ name = ... }]`); the project's own entry in uv.lock, or its manifests, give the direct ones. */
function pythonLockGraph(text: string, dir: string): DependencyGraph {
    const graph: DependencyGraph = { direct: new Set(), parents: new Map(), key: pythonName };
    for (const block of tomlBlocks(text)) {
        const name = nameOf(block);
        if (!name) continue;
        const table = /^\[package\.dependencies\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(block)?.[1] ?? '';
        const array = /^dependencies\s*=\s*\[([\s\S]*?)\]\s*$/m.exec(block)?.[1] ?? '';
        const deps = [...[...table.matchAll(/^([A-Za-z0-9][\w.-]*)\s*=/gm)].map(m => m[1]), ...[...array.matchAll(/name\s*=\s*"([^"]+)"/g)].map(m => m[1])];
        const own = /^source\s*=\s*\{\s*(editable|virtual)\s*=/m.test(block);
        for (const dep of deps) (own ? graph.direct.add(pythonName(dep)) : addParent(graph, dep, name));
    }
    if (graph.direct.size === 0) graph.direct = pythonDeclared(dir).declared;
    return graph;
}

/** Cargo.lock: the workspace's own crates (no `source`) depend directly on the direct dependencies. */
function cargoGraph(text: string): DependencyGraph {
    const graph: DependencyGraph = { direct: new Set(), parents: new Map(), key: same };
    for (const block of tomlBlocks(text)) {
        const name = nameOf(block);
        if (!name) continue;
        const array = /^dependencies\s*=\s*\[([\s\S]*?)\]\s*$/m.exec(block)?.[1] ?? '';
        const deps = [...array.matchAll(/"([^"\s]+)/g)].map(m => m[1]);
        const own = !/^source\s*=/m.test(block);
        for (const dep of deps) (own ? graph.direct.add(dep) : addParent(graph, dep, name));
    }
    return graph;
}

/** requirements.txt: every pinned line is direct, unless pip-compile's `# via` comment names only other packages as needing it. */
function requirementsGraph(text: string): DependencyGraph {
    const graph: DependencyGraph = { direct: new Set(), parents: new Map(), key: pythonName };
    const lines = text.split('\n');
    lines.forEach((line, i) => {
        const name = /^([A-Za-z0-9][\w.-]*)/.exec(line)?.[1];
        if (!name) return;
        const parents = viaComment(lines, i + 1);
        if (parents?.length) parents.forEach(parent => addParent(graph, name, parent));
        else graph.direct.add(pythonName(name));
    });
    return graph;
}

/**
 * The packages pip-compile's comment under a requirement names as needing it; none when the comment
 * also names a requirements file or the project itself (`-r requirements.in`, `app (pyproject.toml)`).
 */
function viaComment(lines: string[], from: number): string[] | undefined {
    const comment: string[] = [];
    for (let i = from; i < lines.length && /^\s+#/.test(lines[i]); i++) comment.push(lines[i].replace(/^\s+#\s*/, ''));
    const text = comment.join(' ').trim();
    if (!text.startsWith('via') || /(^|\s)-[rc]\b|\(/.test(text)) return undefined;
    return text.slice(3).split(/[\s,]+/).filter(Boolean);
}

/** go.mod: modules marked `// indirect` are transitive (go.mod does not say through which). */
function goGraph(text: string): DependencyGraph {
    const graph: DependencyGraph = { direct: new Set(), parents: new Map(), key: same };
    for (const m of text.matchAll(/^\s*(?:require\s+)?([a-z0-9.-]+\.[a-z]+\/[^\s]+)\s+v[0-9][^\s]*(.*)$/gm)) if (!/\/\/\s*indirect/.test(m[2])) graph.direct.add(m[1]);
    return graph;
}
