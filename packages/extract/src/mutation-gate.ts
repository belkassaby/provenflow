/**
 * `--verify-mutation`: a verified patch must also be tested. The checks say the patch removes the
 * finding and the code still builds; they do not say any test would notice if the new lines were
 * wrong. Mutants are seeded on the lines the patch writes (mutation.ts, on a copy of the project
 * with the patch), and the patch stays verified only if the tests kill every one of them and its
 * lines score no lower than the lines it replaced. Verified patches are then ranked by that score.
 *
 * A patch whose lines no operator can mutate (a call added, a release) has nothing to measure and
 * passes; one whose tests cannot run, or fail with the patch, does not.
 */
import type { ProvenflowConfig } from './config.js';
import type { Finding, PatchFile } from './models.js';
import { runMutation, type MutationRun } from './mutation.js';
import type { ChangedLines } from './review.js';
import { materialize } from './tools/workspace.js';

export interface PatchMutation {
    ok: boolean;
    /** Killed / tested on the patch's lines, in percent (undefined: no mutable line). */
    score?: number;
    /** The same on the lines the patch replaces. */
    before?: number;
    mutants: number;
    survived: Array<{ file: string; line: number; operator: string; after: string }>;
    note: string;
}

export interface MutationGateOptions {
    /** The project's files (to detect the test command). */
    files: string[];
    /** Verified patches checked, the first in order (default 5). */
    limit?: number;
    /** Mutants per side of a patch (default 10). */
    max?: number;
    test?: string;
    /** Injected for tests; runMutation by default. */
    mutate?: typeof runMutation;
}

/** The lines a patch changes on one side: between the unchanged start and end of each file. */
export function patchLines(files: PatchFile[], side: 'before' | 'after'): ChangedLines {
    const changed: ChangedLines = new Map();
    for (const f of files) {
        const a = f.before.split('\n');
        const b = f.after.split('\n');
        let start = 0;
        while (start < a.length && start < b.length && a[start] === b[start]) start++;
        let end = 0;
        while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
        const rows = side === 'before' ? a : b;
        const lines = new Set<number>();
        for (let i = start; i < rows.length - end; i++) lines.add(i + 1);
        if (lines.size) changed.set(f.file, lines);
    }
    return changed;
}

/** Whether a patch's mutants were killed, from the runs on the lines it replaces and the lines it writes. */
export function judgeMutation(before: MutationRun, after: MutationRun): PatchMutation {
    const survived = after.mutants.filter(m => !m.killed).map(m => ({ file: m.file, line: m.line, operator: m.operator, after: m.after.trim() }));
    const base = { score: after.score, before: before.score, mutants: after.mutants.length, survived };
    if (after.tests.length === 0 || after.testsFail) return { ...base, ok: false, note: after.notes[0] ?? 'the tests could not run' };
    if (survived.length) return { ...base, ok: false, note: `${survived.length} of ${after.mutants.length} mutant(s) of its lines survive the tests` };
    if (before.score !== undefined && after.score !== undefined && after.score < before.score) return { ...base, ok: false, note: `its lines score ${after.score}%, below the ${before.score}% of the lines it replaces` };
    return { ...base, ok: true, note: after.mutants.length ? `the tests kill all ${after.mutants.length} mutant(s) of its lines` : 'no line it writes can be mutated' };
}

/** One patch: mutation runs on the original lines and, on a copy with the patch, on the new ones. */
export async function mutatePatch(root: string, files: PatchFile[], config: ProvenflowConfig, options: MutationGateOptions): Promise<PatchMutation> {
    const mutate = options.mutate ?? runMutation;
    const settings = { max: options.max ?? 10, test: options.test };
    const before = await mutate(root, options.files, patchLines(files, 'before'), config, settings);
    const ws = materialize(root, new Map(files.map(f => [f.file, f.after])));
    try {
        return judgeMutation(before, await mutate(ws.dir, options.files, patchLines(files, 'after'), config, settings));
    } finally {
        ws.dispose();
    }
}

/**
 * The findings with the first `limit` verified patches mutation-tested: a patch that fails stays,
 * not verified, with the reason. The order of the findings does not change (rankPatches orders patches).
 */
export async function mutationGate(root: string, findings: Finding[], config: ProvenflowConfig, options: MutationGateOptions): Promise<Finding[]> {
    const candidates = findings.filter(f => f.suggestedPatch?.verified && f.suggestedPatch.files?.length).slice(0, options.limit ?? 5);
    const results = new Map<Finding, PatchMutation>();
    for (const f of candidates) results.set(f, await mutatePatch(root, f.suggestedPatch!.files!, config, options));
    return findings.map(f => {
        const m = results.get(f);
        if (!m) return f;
        const p = f.suggestedPatch!;
        return { ...f, suggestedPatch: { ...p, mutation: m, verified: m.ok, note: m.ok ? `${p.note} Mutation: ${m.note}.` : `Not verified by mutation testing: ${m.note}. ${p.note}` } };
    });
}

/** Findings with verified patches, those whose lines the tests check best first (a patch not mutation-tested after those that were). */
export function rankPatches(findings: Finding[]): Finding[] {
    const rank = (f: Finding) => {
        const m = f.suggestedPatch?.mutation;
        return m ? (m.score ?? 100) : -1;
    };
    return findings.map((f, i) => ({ f, i })).sort((a, b) => rank(b.f) - rank(a.f) || a.i - b.i).map(x => x.f);
}
