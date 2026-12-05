/**
 * Hotspots: complex code that changes often. How often a file changed comes from git (commits that
 * touched it in the last months); complex code nobody touches costs little, complex code changed every
 * week is where bugs and slow reviews come from, so it is what to simplify first. The same `git log`
 * gives who made each change (ownership.ts) and which files change together (coupling.ts).
 */
import { spawnSync } from 'node:child_process';

/** How many months of history count, by default. */
export const DEFAULT_CHURN_MONTHS = 12;
const MAX_LOG_BYTES = 256 * 1024 * 1024;

/** A commit of the period (merges left out): its author, as `.mailmap` names them, and the files it changed. */
export interface GitCommit {
    /** The author's email, the author's identity (after `.mailmap`). */
    email: string;
    /** The author's name as git shows it (after `.mailmap`). */
    name: string;
    /** Author date, in seconds since 1970. */
    time: number;
    /** Files changed, relative to the analysed folder. */
    files: string[];
}

export interface Churn {
    months: number;
    /** Commits in the period. */
    commits: number;
    /** Commits that touched each file (paths relative to the analysed folder). */
    changes: Map<string, number>;
    /** The commits themselves, newest first (for ownership and change coupling). */
    log?: GitCommit[];
}

/** The commits of the last `months` per file, or nothing when the folder is not in a git repository. */
export function readChurn(root: string, months = DEFAULT_CHURN_MONTHS): Churn | undefined {
    const format = '--format=%x1e%aE%x1f%aN%x1f%at';
    const r = spawnSync('git', ['log', `--since=${months}.months`, '--no-merges', '--use-mailmap', '--name-only', '--relative', format], { cwd: root, encoding: 'utf8', maxBuffer: MAX_LOG_BYTES });
    if (r.status !== 0 || r.error) return undefined;
    const log = r.stdout.split('\x1e').slice(1).map(parseCommit);
    const changes = new Map<string, number>();
    for (const commit of log) {
        for (const file of commit.files) changes.set(file, (changes.get(file) ?? 0) + 1);
    }
    return { months, commits: log.length, changes, log };
}

/** One commit of the log: its header line (email, name, time) and the files under it. */
function parseCommit(text: string): GitCommit {
    const [header, ...files] = text.split('\n');
    const [email = '', name = '', time = '0'] = header.split('\x1f');
    return { email: email.toLowerCase(), name, time: Number(time), files: [...new Set(files.filter(Boolean))] };
}
