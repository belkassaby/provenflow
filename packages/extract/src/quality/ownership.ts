/**
 * Ownership: who made the changes of the period to each file and module (layer, package or top
 * folder), from the commits the hotspots are weighed with. Two kinds of knowledge are at risk: files
 * mostly changed by authors who have left (no commit in the last `inactiveMonths`), and hotspots only
 * one author has changed (bus factor 1). Authors are told apart by email, after `.mailmap`; their
 * names are shown as git shows them, or as "author 1", "author 2"... when the config asks.
 */
import type { OwnershipConfig } from '../config.js';
import type { GitCommit } from './churn.js';

export const DEFAULT_INACTIVE_MONTHS = 3;
const LISTED = 10;
const SECONDS_PER_MONTH = 30.44 * 24 * 3600;
/** A file counts as at risk when authors who left made at least this share of its changes (percent). */
const AT_RISK_SHARE = 50;

export interface FileOwnership {
    file: string;
    /** The layer, package or top folder of the file. */
    module: string;
    /** Commits that changed the file in the period. */
    changes: number;
    authors: number;
    mainAuthor: string;
    /** Share of the changes made by the main author, in percent. */
    mainShare: number;
    /** Share of the changes made by authors with no commit in the last `inactiveMonths`, in percent. */
    inactiveShare: number;
}

export interface ModuleOwnership extends Omit<FileOwnership, 'file'> {
    /** Files of the module changed in the period. */
    files: number;
}

export interface OwnershipMetrics {
    inactiveMonths: number;
    /** Names replaced with "author 1", "author 2"... */
    anonymous: boolean;
    /** Authors of the period, and those of them with a commit in the last `inactiveMonths`. */
    authors: number;
    activeAuthors: number;
    /** Each module, the most changed first. */
    modules: ModuleOwnership[];
    /** Each file changed in the period, the most changed first. */
    files: FileOwnership[];
    /** The files most changed by authors who have left (at least half of their changes), up to 10. */
    knowledgeLoss: FileOwnership[];
    /** How many files authors who have left made at least half of the changes of. */
    knowledgeLossFiles: number;
    /** The files of the hotspots only one author changed. */
    busFactorOne: FileOwnership[];
}

export interface OwnershipInput {
    /** The files to report on (source files that still exist). */
    consider: (file: string) => boolean;
    moduleOf: (file: string) => string;
    /** The files of the hotspots, most important first. */
    hotspotFiles: string[];
    settings: Required<OwnershipConfig>;
    /** Now, in seconds since 1970 (tests). */
    now?: number;
}

interface Author {
    /** The newest name git shows for the email. */
    name: string;
    last: number;
    changes: number;
}

/** Who changed what in the commits of the period. */
export function analyseOwnership(log: GitCommit[], input: OwnershipInput): OwnershipMetrics {
    const authors = authorsOf(log);
    const since = (input.now ?? Date.now() / 1000) - input.settings.inactiveMonths * SECONDS_PER_MONTH;
    const inactive = new Set([...authors].filter(([, a]) => a.last < since).map(([id]) => id));
    const names = displayNames(authors, input.settings);
    const summarise = (tally: Map<string, number>) => ownershipOf(tally, inactive, names);
    const byFile = tallies(log, input.consider, file => file);
    const files = [...byFile].map(([file, tally]) => ({ file, module: input.moduleOf(file), ...summarise(tally) })).sort(mostChanged);
    const byModule = tallies(log, input.consider, input.moduleOf);
    const modules = [...byModule].map(([module, tally]) => ({ module, files: files.filter(f => f.module === module).length, ...summarise(tally) })).sort(mostChanged);
    const atRisk = files.filter(f => f.inactiveShare >= AT_RISK_SHARE).sort((a, b) => b.changes * b.inactiveShare - a.changes * a.inactiveShare);
    const byName = new Map(files.map(f => [f.file, f]));
    const busFactorOne = [...new Set(input.hotspotFiles)].map(f => byName.get(f)).filter((f): f is FileOwnership => f?.authors === 1);
    return {
        inactiveMonths: input.settings.inactiveMonths,
        anonymous: input.settings.anonymous,
        authors: authors.size,
        activeAuthors: authors.size - inactive.size,
        modules,
        files,
        knowledgeLoss: atRisk.slice(0, LISTED),
        knowledgeLossFiles: atRisk.length,
        busFactorOne
    };
}

function mostChanged(a: { changes: number }, b: { changes: number }): number {
    return b.changes - a.changes;
}

/** An author's identity: the email, or the name when the commit has none. */
function authorId(c: GitCommit): string {
    return c.email || c.name;
}

/** Each author of the log (newest commits first): newest name, last commit and number of commits. */
function authorsOf(log: GitCommit[]): Map<string, Author> {
    const authors = new Map<string, Author>();
    for (const c of log) {
        const known = authors.get(authorId(c));
        if (known) {
            known.last = Math.max(known.last, c.time);
            known.changes++;
        } else authors.set(authorId(c), { name: c.name || c.email, last: c.time, changes: 1 });
    }
    return authors;
}

/** The name shown for each author: as git shows it, or "author N" by number of commits. */
function displayNames(authors: Map<string, Author>, { anonymous }: Required<OwnershipConfig>): Map<string, string> {
    if (!anonymous) return new Map([...authors].map(([id, a]) => [id, a.name]));
    const ranked = [...authors].sort(([x, a], [y, b]) => b.changes - a.changes || x.localeCompare(y));
    return new Map(ranked.map(([id], i) => [id, `author ${i + 1}`]));
}

/** Commits per author for each key (a file, or the module of a file); a commit counts once per key. */
function tallies(log: GitCommit[], consider: (file: string) => boolean, keyOf: (file: string) => string): Map<string, Map<string, number>> {
    const out = new Map<string, Map<string, number>>();
    for (const c of log) {
        for (const key of new Set(c.files.filter(consider).map(keyOf))) {
            const tally = out.get(key) ?? new Map<string, number>();
            tally.set(authorId(c), (tally.get(authorId(c)) ?? 0) + 1);
            out.set(key, tally);
        }
    }
    return out;
}

const percent = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);

function ownershipOf(tally: Map<string, number>, inactive: Set<string>, names: Map<string, string>): Omit<FileOwnership, 'file' | 'module'> {
    const [main, mainChanges] = [...tally].sort(([x, a], [y, b]) => b - a || x.localeCompare(y))[0];
    const changes = [...tally.values()].reduce((n, c) => n + c, 0);
    const gone = [...tally].filter(([id]) => inactive.has(id)).reduce((n, [, c]) => n + c, 0);
    return { changes, authors: tally.size, mainAuthor: names.get(main) ?? main, mainShare: percent(mainChanges, changes), inactiveShare: percent(gone, changes) };
}
