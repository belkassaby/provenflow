/** The GitHub REST API as the reviews use it, and the marker that identifies ProvenFlow's comments. */

export interface GithubTarget {
    token: string;
    repository: string;
    pull: number;
    commit: string;
    apiUrl?: string;
}

/** Hidden in each comment, so a later run knows which findings it already reported. */
export const marker = (key: string) => `<!-- provenflow:${key.replace(/--/g, '- -')} -->`;
export const MARKER = /<!-- provenflow:(.+?) -->/;

/**
 * The comment key of a ProvenFlow comment: the finding key (rule|subject|file), with `#2`, `#3`... for
 * the later findings of the same key (see commentKeys); or `summary`/`fixed`; undefined for other comments.
 */
export function commentKey(body: string): string | undefined {
    return MARKER.exec(body)?.[1].replace(/- -/g, '--');
}

/** The finding key of a comment key: without the occurrence number. */
export function findingKeyOfComment(key: string): string {
    return key.replace(/#\d+$/, '');
}

/** A ProvenFlow comment (or thread) of a pull request: its key, the line it is on, and its order of posting. */
export interface KeyedComment<T> {
    key: string;
    line: number;
    order: number;
    item: T;
}

/**
 * The comments by key, each under one of its own. Versions before the occurrence numbers gave several
 * findings of one rule, subject and file the same plain key: the second, third... comment with a key
 * (in line order, as commentKeys numbers the findings) takes the next free `#2`, `#3`..., so that each
 * is matched to a finding, and answered as fixed, on its own.
 */
export function byCommentKey<T>(comments: Array<KeyedComment<T>>): Map<string, T> {
    const keyed = new Map<string, T>();
    const repeated: Array<KeyedComment<T>> = [];
    for (const c of [...comments].sort((a, b) => a.line - b.line || a.order - b.order)) {
        if (keyed.has(c.key)) repeated.push(c);
        else keyed.set(c.key, c.item);
    }
    for (const c of repeated) {
        const base = findingKeyOfComment(c.key);
        let n = 2;
        while (keyed.has(`${base}#${n}`)) n++;
        keyed.set(`${base}#${n}`, c.item);
    }
    return keyed;
}

/** Hidden next to the marker: the ProvenFlow version that made the finding, so answers can be weighed per version. */
export const versionMarker = (version: string) => `<!-- provenflow-version:${version} -->`;
const VERSION_MARKER = /<!-- provenflow-version:([\w.+-]+) -->/;

/** The version that wrote a ProvenFlow comment; undefined for comments of versions before 0.2.1. */
export function commentVersion(body: string): string | undefined {
    return VERSION_MARKER.exec(body)?.[1];
}

export interface GithubApi {
    call(method: string, path: string, body?: unknown): Promise<Response>;
    /** Every page of a list (up to 2,000 items). */
    all<T>(path: string): Promise<T[]>;
}

export function githubApi(target: GithubTarget, fetchImpl: typeof fetch): GithubApi {
    const base = target.apiUrl ?? 'https://api.github.com';
    const headers = { authorization: `Bearer ${target.token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' };
    const call = (method: string, path: string, body?: unknown) => fetchImpl(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return {
        call,
        async all<T>(path: string): Promise<T[]> {
            const out: T[] = [];
            for (let page = 1; page <= 20; page++) {
                const res = await call('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
                if (!res.ok) throw new Error(`GitHub: HTTP ${res.status} reading ${path}: ${(await res.text()).slice(0, 200)}`);
                const items = (await res.json()) as T[];
                out.push(...items);
                if (items.length < 100) break;
            }
            return out;
        }
    };
}
