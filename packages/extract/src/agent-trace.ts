/**
 * Agent Trace records (https://agent-trace.dev/, RFC v0.1.0): which line ranges of which files an AI
 * wrote, per revision. A record is JSON:
 *
 *   { version, id, timestamp, vcs?: { type, revision }, tool?, files: [{ path, conversations: [{
 *       contributor?: { type: human|ai|mixed|unknown, model_id? },
 *       ranges: [{ start_line, end_line, content_hash?, contributor? }] }] }] }
 *
 * Line numbers are 1-based and refer to the file at the recorded revision (`vcs.revision`), so the
 * owner of a line today is found as the spec says: `git blame` gives the commit that last touched it
 * and the line's number in that commit, and the trace of that commit and file says who wrote it.
 *
 * The spec leaves storage to implementations. Records are read from:
 * - `.agent-trace/` (or the folders and files of the config's `agents.traces`): `*.json` files
 *   holding one record or an array of them, and `*.jsonl` files with one record per line;
 * - git notes under `refs/notes/agent-trace` on the commits of the change, a note holding records
 *   as JSON or JSON Lines; a record without `vcs` is about the commit the note is on.
 *
 * Assumptions where the spec is silent: ranges are inclusive; `ai` and `mixed` (AI output a human
 * edited) count as agent-written, `human` and `unknown` do not; a range's contributor overrides its
 * conversation's; a record without a revision in a file is about the working tree as it is; the
 * version is not checked (the spec's own example, "0.1.0", fails its schema's pattern).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const AGENT_TRACE_DIR = '.agent-trace';
export const AGENT_TRACE_NOTES = 'refs/notes/agent-trace';

type ContributorType = 'human' | 'ai' | 'mixed' | 'unknown';

interface TraceContributor {
    type?: ContributorType;
    model_id?: string;
}

interface TraceRange {
    start_line?: number;
    end_line?: number;
    contributor?: TraceContributor;
}

export interface TraceRecord {
    version?: string;
    id?: string;
    vcs?: { type?: string; revision?: string };
    files?: Array<{ path?: string; conversations?: Array<{ contributor?: TraceContributor; ranges?: TraceRange[] }> }>;
}

/** The line ranges attributed to AI, per revision ('' for records without one) and file. */
export interface TraceIndex {
    byRevision: Map<string, Map<string, Array<[number, number]>>>;
    records: number;
}

/** Where a line of the current file came from (git blame): its commit, its number and path there. */
export interface LineOrigin {
    sha: string;
    line: number;
    file: string;
}

const AI_TYPES = new Set<ContributorType>(['ai', 'mixed']);

/** Every record of the project's files and of the notes on the commits since `base`. */
export function readTraceRecords(root: string, base: string | undefined, sources: string[] = [AGENT_TRACE_DIR]): TraceRecord[] {
    const fromFiles = sources.flatMap(source => recordsUnder(join(root, source)));
    return base ? [...fromFiles, ...noteRecords(root, base)] : fromFiles;
}

function recordsUnder(path: string): TraceRecord[] {
    if (!existsSync(path)) return [];
    if (!statSync(path).isDirectory()) return /\.jsonl?$/.test(path) ? parseRecords(readFileSync(path, 'utf8')) : [];
    return readdirSync(path)
        .sort()
        .flatMap(name => recordsUnder(join(path, name)));
}

/** Records in a text: one JSON value (a record or an array of them), or JSON Lines. Unreadable lines are skipped. */
export function parseRecords(text: string): TraceRecord[] {
    const values = (() => {
        try {
            return [JSON.parse(text) as unknown];
        } catch {
            return text.split('\n').flatMap(line => parseLine(line));
        }
    })();
    return values.flat().filter((v): v is TraceRecord => typeof v === 'object' && v !== null && Array.isArray((v as TraceRecord).files));
}

function parseLine(line: string): unknown[] {
    if (!line.trim()) return [];
    try {
        return [JSON.parse(line) as unknown];
    } catch {
        return [];
    }
}

/** The records in the notes of the commits since `base`, each about its commit unless it names a revision. */
function noteRecords(root: string, base: string): TraceRecord[] {
    const log = spawnSync('git', ['log', `--notes=${AGENT_TRACE_NOTES}`, '--format=%H%x1f%N%x1e', `${base}..HEAD`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (log.status !== 0) return [];
    return log.stdout.split('\x1e').flatMap(entry => {
        const [sha, note] = entry.trim().split('\x1f');
        if (!sha || !note?.trim()) return [];
        return parseRecords(note).map(r => (r.vcs?.revision ? r : { ...r, vcs: { type: 'git', revision: sha } }));
    });
}

/** The AI-attributed ranges of the records, by revision and file. */
export function traceIndex(records: TraceRecord[]): TraceIndex {
    const byRevision = new Map<string, Map<string, Array<[number, number]>>>();
    for (const record of records) {
        const files = byRevision.get(record.vcs?.revision ?? '') ?? new Map<string, Array<[number, number]>>();
        for (const file of record.files ?? []) {
            const ranges = aiRanges(file.conversations ?? []);
            if (file.path && ranges.length) files.set(normalisePath(file.path), [...(files.get(normalisePath(file.path)) ?? []), ...ranges]);
        }
        if (files.size) byRevision.set(record.vcs?.revision ?? '', files);
    }
    return { byRevision, records: records.length };
}

function aiRanges(conversations: Array<{ contributor?: TraceContributor; ranges?: TraceRange[] }>): Array<[number, number]> {
    return conversations.flatMap(c =>
        (c.ranges ?? []).flatMap((r): Array<[number, number]> => {
            const type = (r.contributor ?? c.contributor)?.type;
            const valid = Number.isInteger(r.start_line) && Number.isInteger(r.end_line) && r.start_line! >= 1 && r.end_line! >= r.start_line!;
            return valid && type && AI_TYPES.has(type) ? [[r.start_line!, r.end_line!]] : [];
        })
    );
}

const normalisePath = (path: string) => path.replace(/\\/g, '/').replace(/^\.?\//, '');

/**
 * Whether the records attribute a line to an AI: the trace of the commit that last touched it (a
 * full or abbreviated revision), at its number there; or a record without a revision, at its number now.
 */
export function tracedToAgent(index: TraceIndex, file: string, line: number, origin: LineOrigin | undefined): boolean {
    const within = (ranges: Array<[number, number]> | undefined, n: number) => !!ranges?.some(([a, b]) => n >= a && n <= b);
    if (within(index.byRevision.get('')?.get(file), line)) return true;
    if (!origin) return false;
    for (const [revision, files] of index.byRevision) {
        if (revision.length < 7 || !origin.sha.startsWith(revision)) continue;
        if (within(files.get(origin.file), origin.line) || within(files.get(file), origin.line)) return true;
    }
    return false;
}
