/**
 * What the git history says besides churn: ownership (ownership.ts) and change coupling
 * (coupling.ts), both from the commits the hotspots are weighed with, so one `git log` serves all
 * three. Modules are the config's layers, else the package roots (package.json, top-level
 * __init__.py), else the top folder.
 */
import { packageRoots, type PackageRoots } from '../architecture.js';
import type { HotspotsConfig, ProvenflowConfig } from '../config.js';
import type { Facts } from '../ir.js';
import type { Finding } from '../models.js';
import { matchesAny } from '../scan.js';
import type { Churn } from './churn.js';
import { analyseCoupling, DEFAULT_COUPLING, type CouplingMetrics } from './coupling.js';
import { analyseOwnership, DEFAULT_INACTIVE_MONTHS, type OwnershipMetrics } from './ownership.js';

export interface GitHistoryResult {
    ownership?: OwnershipMetrics;
    coupling?: CouplingMetrics;
    findings: Finding[];
}

type Part = 'ownership' | 'coupling';

/** A part of the `hotspots` config: off when `false`, else its fields over the defaults. */
function settingsOf<K extends Part>(hotspots: HotspotsConfig | undefined, part: K, defaults: Required<Exclude<HotspotsConfig[K], boolean | undefined>>): typeof defaults | undefined {
    const value = hotspots?.[part];
    if (value === false) return undefined;
    return { ...defaults, ...(typeof value === 'object' ? value : {}) };
}

/** Ownership and change coupling of the analysed files, when the code base has git history. */
export function analyseGitHistory(facts: Facts, config: ProvenflowConfig, churn: Churn | undefined, skip: (file: string) => boolean, hotspotFiles: string[]): GitHistoryResult {
    if (!churn?.log || config.hotspots === false) return { findings: [] };
    const ownershipSettings = settingsOf(config.hotspots, 'ownership', { inactiveMonths: DEFAULT_INACTIVE_MONTHS, anonymous: false });
    const couplingSettings = settingsOf(config.hotspots, 'coupling', DEFAULT_COUPLING);
    const current = new Set(facts.files);
    const consider = (file: string) => current.has(file) && !skip(file);
    const packages = packageRoots(facts);
    const { boundaryOf, moduleOf } = modules(packages, config);
    const ownership = ownershipSettings && analyseOwnership(churn.log, { consider, moduleOf, hotspotFiles, settings: ownershipSettings });
    const coupling = couplingSettings && analyseCoupling(churn.log, { consider, boundaryOf, moduleOf, imports: importsOf(facts, packages), settings: couplingSettings, months: churn.months });
    return { ownership, coupling: coupling?.metrics, findings: coupling?.findings ?? [] };
}

/** The layer or package of a file (when the config's layers or the package roots place it), and its module (else its top folder). */
function modules(packages: PackageRoots, config: ProvenflowConfig): { boundaryOf: (file: string) => string | undefined; moduleOf: (file: string) => string } {
    const layers = config.layers ?? [];
    const boundaryOf = (file: string) => layers.find(l => matchesAny(file, l.paths))?.name ?? packages.of(file);
    return { boundaryOf, moduleOf: file => boundaryOf(file) ?? (file.includes('/') ? file.slice(0, file.indexOf('/')) : '.') };
}

/**
 * Whether a file imports another: directly (a compiled path such as out/x.js counts as its source,
 * src/x.ts), or, for the entry module of a package, through the package's name.
 */
function importsOf(facts: Facts, packages: PackageRoots): (from: string, to: string) => boolean {
    const source = (file: string) => [file, file.replace(/\/(out|dist|build|lib)\//, '/src/').replace(/\.d\.ts$|\.js$/, '.ts'), file.replace(/\.js$/, '.ts')];
    const edges = new Set(facts.modules.flatMap(m => m.imports.flatMap(i => (i.resolved ? source(i.resolved) : [])).map(to => `${m.file}\0${to}`)));
    const throughEntry = (from: string, to: string) => {
        const [a, b] = [packages.of(from), packages.of(to)];
        return !!a && !!b && a !== b && packages.entries.get(b) === to && packages.uses(a, b);
    };
    return (from, to) => edges.has(`${from}\0${to}`) || throughEntry(from, to);
}
