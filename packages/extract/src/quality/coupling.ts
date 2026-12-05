/**
 * Change coupling: files that change in the same commits. Two files changed together in most of their
 * commits depend on each other, whether the imports say so or not. Inside a module that is usually
 * cohesion; across layers or packages, with no import between the two, it is a hidden dependency (a
 * rule, a format or a protocol both sides must agree on), reported as `change-coupling`. Commits that
 * change many files (mass renames, reformatting) say nothing about coupling and are left out, as are
 * merge commits (the log has none).
 */
import type { CouplingConfig } from '../config.js';
import type { Finding } from '../models.js';
import type { GitCommit } from './churn.js';

export const DEFAULT_COUPLING: Required<CouplingConfig> = { minCommits: 5, minConfidence: 0.5, maxFiles: 50, severity: 'info' };
/** Pairs kept in the metrics, the most coupled first. */
const KEPT = 200;

export interface CoupledPair {
    files: [string, string];
    /** The layer, package or top folder of each file. */
    modules: [string, string];
    /** Commits that changed both files. */
    shared: number;
    /** Commits that changed each file. */
    commits: [number, number];
    /** Shared commits over the mean of both files' commits, in percent. */
    confidence: number;
    /** The files are in different layers or packages. */
    crossing: boolean;
    /** One of the files imports the other: the dependency is visible. */
    imported: boolean;
}

export interface CouplingMetrics {
    minCommits: number;
    /** 0 to 1. */
    minConfidence: number;
    maxFiles: number;
    /** Commits looked at (merges and commits over `maxFiles` files left out). */
    commits: number;
    /** The coupled pairs, the most coupled first (up to 200). */
    pairs: CoupledPair[];
    /** Coupled pairs across layers or packages with no import between them (the findings). */
    crossBoundary: number;
}

export interface CouplingInput {
    /** The files to look at (source files that still exist). */
    consider: (file: string) => boolean;
    /** The layer or package of a file, when the config's layers or the package roots place it. */
    boundaryOf: (file: string) => string | undefined;
    moduleOf: (file: string) => string;
    /** Whether `from` imports `to`. */
    imports: (from: string, to: string) => boolean;
    settings: Required<CouplingConfig>;
    months: number;
}

/** The coupled pairs of the log, and a finding for each pair across layers or packages that no import explains. */
export function analyseCoupling(log: GitCommit[], input: CouplingInput): { metrics: CouplingMetrics; findings: Finding[] } {
    const { minCommits, minConfidence, maxFiles } = input.settings;
    const commits = log.filter(c => c.files.length <= maxFiles);
    const { revisions, together } = coChanges(commits, input.consider);
    const pairs = [...together]
        .filter(([, shared]) => shared >= minCommits)
        .map(([key, shared]) => pairOf(key.split('\0') as [string, string], shared, revisions, input))
        .filter(p => p.confidence >= minConfidence * 100)
        .sort((a, b) => b.confidence - a.confidence || b.shared - a.shared || a.files[0].localeCompare(b.files[0]));
    const hidden = pairs.filter(p => p.crossing && !p.imported);
    return {
        metrics: { minCommits, minConfidence, maxFiles, commits: commits.length, pairs: pairs.slice(0, KEPT), crossBoundary: hidden.length },
        findings: hidden.map(p => couplingFinding(p, input))
    };
}

/** Commits per file, and commits per pair of files (key "a\0b", a before b). */
function coChanges(commits: GitCommit[], consider: (file: string) => boolean): { revisions: Map<string, number>; together: Map<string, number> } {
    const revisions = new Map<string, number>();
    const together = new Map<string, number>();
    for (const c of commits) {
        const files = c.files.filter(consider).sort();
        for (const [i, a] of files.entries()) {
            revisions.set(a, (revisions.get(a) ?? 0) + 1);
            for (const b of files.slice(i + 1)) together.set(`${a}\0${b}`, (together.get(`${a}\0${b}`) ?? 0) + 1);
        }
    }
    return { revisions, together };
}

function pairOf(files: [string, string], shared: number, revisions: Map<string, number>, input: CouplingInput): CoupledPair {
    const [a, b] = files;
    const commits: [number, number] = [revisions.get(a) ?? 0, revisions.get(b) ?? 0];
    const [x, y] = [input.boundaryOf(a), input.boundaryOf(b)];
    return {
        files,
        modules: [input.moduleOf(a), input.moduleOf(b)],
        shared,
        commits,
        confidence: Math.round((shared / ((commits[0] + commits[1]) / 2)) * 100),
        crossing: x !== undefined && y !== undefined && x !== y,
        imported: input.imports(a, b) || input.imports(b, a)
    };
}

function couplingFinding(p: CoupledPair, input: CouplingInput): Finding {
    const [a, b] = p.files;
    return {
        rule: 'change-coupling',
        category: 'architecture',
        severity: input.settings.severity,
        subject: `${a} and ${b}`,
        message: `${a} (${p.modules[0]}) and ${b} (${p.modules[1]}) changed together in ${p.shared} commits over the last ${input.months} months (${p.confidence}% of their changes), though they are in different parts and neither imports the other: a dependency the code does not show.`,
        fix: `Find what the two files must agree on (a rule, a data format, a protocol, a copied constant) and give it one home both import, or move the two into one part if they are one concern. If the coupling is intended (a server route and its client), add it to "ignore" in provenflow.config.json with the reason.`,
        loc: { file: a, line: 1 },
        related: [{ file: b, line: 1 }],
        source: 'analysis'
    };
}
