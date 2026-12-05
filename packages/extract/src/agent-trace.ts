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
 *
 * Malformed input is skipped, not fatal: a line that is not JSON, a record without `files` or with
 * a revision that is not a string, and a file entry, conversation or range of the wrong shape are
 * each left out with a diagnostic, and the valid records and entries around them are still used.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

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

/** Every record of the project's files and of the notes on the commits since `base`; what was skipped goes to `diagnostics`. */
export function readTraceRecords(root: string, base: string | undefined, sources: string[] = [AGENT_TRACE_DIR], diagnostics?: string[]): TraceRecord[] {
    const fromFiles = sources.flatMap(source => recordsUnder(root, join(root, source), diagnostics));
    return base ? [...fromFiles, ...noteRecords(root, base, diagnostics)] : fromFiles;
}

function recordsUnder(root: string, path: string, diagnostics?: string[]): TraceRecord[] {
    if (!existsSync(path)) return [];
    if (!statSync(path).isDirectory()) return /\.jsonl?$/.test(path) ? parseRecords(readFileSync(path, 'utf8'), relative(root, path) || path, diagnostics) : [];
    return readdirSync(path)
        .sort()
        .flatMap(name => recordsUnder(root, join(path, name), diagnostics));
}

/**
 * Records in a text: one JSON value (a record or an array of them), or JSON Lines. Lines that are not
 * JSON, and records or parts of records of the wrong shape, are skipped and named in `diagnostics`.
 */
export function parseRecords(text: string, where = 'Agent Trace input', diagnostics?: string[]): TraceRecord[] {
    return jsonValues(text, where, diagnostics).flatMap(({ value, at }) => {
        const record = validRecord(value, at, diagnostics);
        return record ? [record] : [];
    });
}

interface Located {
    value: unknown;
    at: string;
}

function jsonValues(text: string, where: string, diagnostics?: string[]): Located[] {
    try {
        return spread(JSON.parse(text) as unknown, where);
    } catch {
        return text.split('\n').flatMap((line, i) => (line.trim() ? jsonLine(line, `${where}, line ${i + 1}`, diagnostics) : []));
    }
}

function jsonLine(line: string, at: string, diagnostics?: string[]): Located[] {
    try {
        return spread(JSON.parse(line) as unknown, at);
    } catch {
        diagnostics?.push(`${at}: not JSON`);
        return [];
    }
}

/** A value, or the items of an array of records, each with where it is. */
function spread(value: unknown, at: string): Located[] {
    return Array.isArray(value) ? value.map((item, i) => ({ value: item, at: `${at}, record ${i + 1}` })) : [{ value, at }];
}

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Absent, or an object whose `type`, when given, is a string. */
const isContributor = (value: unknown) => value === undefined || (isObject(value) && (value['type'] === undefined || typeof value['type'] === 'string'));

/** Keeps the items `valid` accepts; each one it rejects is named in `diagnostics`. */
function validItems<T>(items: unknown[], at: string, valid: (item: unknown, at: string, diagnostics?: string[]) => T | string, diagnostics?: string[]): T[] {
    return items.flatMap((item, i) => {
        const result = valid(item, `${at}[${i}]`, diagnostics);
        if (typeof result !== 'string') return [result];
        diagnostics?.push(`${at}[${i}]: ${result}, skipped`);
        return [];
    });
}

/** Why a value is not a record, if it is not: without a files array, or a revision that is not a string, it cannot be placed. */
function recordProblem(value: unknown): string | undefined {
    if (!isObject(value)) return 'not an object';
    if (!Array.isArray(value['files'])) return 'no files array';
    const vcs = value['vcs'];
    if (vcs === undefined) return undefined;
    if (!isObject(vcs)) return 'vcs is not an object';
    return vcs['revision'] === undefined || typeof vcs['revision'] === 'string' ? undefined : 'vcs.revision is not a string';
}

/** A record with only its well-formed file entries, conversations and ranges; undefined (with a diagnostic) when it is not a record. */
function validRecord(value: unknown, at: string, diagnostics?: string[]): TraceRecord | undefined {
    const problem = recordProblem(value);
    if (problem || !isObject(value)) {
        diagnostics?.push(`${at}: ${problem ?? 'not an object'}, record skipped`);
        return undefined;
    }
    return { ...(value as TraceRecord), files: validItems(value['files'] as unknown[], `${at}: files`, validFile, diagnostics) };
}

type TraceFile = NonNullable<TraceRecord['files']>[number];
type TraceConversation = NonNullable<TraceFile['conversations']>[number];

function validFile(file: unknown, at: string, diagnostics?: string[]): TraceFile | string {
    if (!isObject(file) || typeof file['path'] !== 'string' || !file['path']) return 'not a file entry with a path';
    if (!Array.isArray(file['conversations'])) return 'no conversations array';
    return { path: file['path'], conversations: validItems(file['conversations'], `${at}.conversations`, validConversation, diagnostics) };
}

function validConversation(conversation: unknown, at: string, diagnostics?: string[]): TraceConversation | string {
    if (!isObject(conversation) || !Array.isArray(conversation['ranges'])) return 'not a conversation with a ranges array';
    if (!isContributor(conversation['contributor'])) return 'contributor is not an object with a type';
    return { contributor: conversation['contributor'] as TraceContributor | undefined, ranges: validItems(conversation['ranges'], `${at}.ranges`, validRange, diagnostics) };
}

function validRange(range: unknown): TraceRange | string {
    if (!isObject(range) || !isContributor(range['contributor'])) return 'not a range';
    return range as TraceRange;
}

/** The records in the notes of the commits since `base`, each about its commit unless it names a revision. */
function noteRecords(root: string, base: string, diagnostics?: string[]): TraceRecord[] {
    const log = spawnSync('git', ['log', `--notes=${AGENT_TRACE_NOTES}`, '--format=%H%x1f%N%x1e', `${base}..HEAD`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (log.status !== 0) return [];
    return log.stdout.split('\x1e').flatMap(entry => {
        const [sha, note] = entry.trim().split('\x1f');
        if (!sha || !note?.trim()) return [];
        return parseRecords(note, `the ${AGENT_TRACE_NOTES} note on ${sha.slice(0, 7)}`, diagnostics).map(r => (r.vcs?.revision ? r : { ...r, vcs: { type: 'git', revision: sha } }));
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
