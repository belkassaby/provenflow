/**
 * Azure DevOps pull requests: a review posted from an Azure Pipelines run, as `pflow review --azure`
 * does it. The iteration analysed (the push of the run's source commit) gets a status (succeeded,
 * failed or error, with the counts and a link to the run), which a branch policy can require, one comment thread per new finding on its line, and
 * one summary thread edited on each run. Each thread carries the finding's hidden marker, as the
 * GitHub comments do, so a later run neither repeats it nor misses that it was fixed.
 */
import { byCommentKey, commentKey, marker } from './github-api.js';
import type { ReviewComment } from './review.js';
import { PROVENFLOW_VERSION } from './version.js';

export interface AzureTarget {
    /** System.AccessToken (the build service's token, mapped as SYSTEM_ACCESSTOKEN). */
    token: string;
    /** System.CollectionUri, e.g. https://dev.azure.com/org/. */
    collectionUri: string;
    project: string;
    repositoryId: string;
    pull: number;
    /** The pull request's source commit. */
    commit: string;
    /** The run's page, linked from the status. */
    runUrl?: string;
}

export type AzureState = 'succeeded' | 'failed' | 'error';

/** What a review posts to an Azure DevOps pull request. */
export interface AzureReview {
    summary: string;
    comments: ReviewComment[];
    /** Findings on the changed lines now (including those without a thread). */
    keys: string[];
    state: AzureState;
    /** The status's one line: counts of the findings. */
    description: string;
}

export interface AzurePublishResult {
    posted: number;
    alreadyReported: number;
    fixed: number;
    /** Threads Azure DevOps refused, folded into the summary. */
    folded: number;
}

interface AzureComment {
    id: number;
    content?: string;
}

interface AzureThread {
    id: number;
    status?: string | number;
    isDeleted?: boolean;
    comments?: AzureComment[];
    threadContext?: { rightFileStart?: { line?: number } };
}

const API_VERSION = '7.1';
const SUMMARY = 'summary';
const STATUS_CONTEXT = { name: 'provenflow', genre: 'code-review' };

/** The pull request of an Azure Pipelines run (its predefined variables), if any. */
export function azureTargetFromEnv(env: NodeJS.ProcessEnv = process.env): AzureTarget | undefined {
    const token = env['SYSTEM_ACCESSTOKEN'];
    const collectionUri = env['SYSTEM_COLLECTIONURI'];
    const project = env['SYSTEM_TEAMPROJECT'];
    const repositoryId = env['BUILD_REPOSITORY_ID'];
    const pull = Number(env['SYSTEM_PULLREQUEST_PULLREQUESTID']);
    if (!token || !collectionUri || !project || !repositoryId || !Number.isInteger(pull) || pull <= 0) return undefined;
    const base = collectionUri.endsWith('/') ? collectionUri : `${collectionUri}/`;
    const build = env['BUILD_BUILDID'];
    const runUrl = build ? `${base}${encodeURIComponent(project)}/_build/results?buildId=${build}` : undefined;
    return { token, collectionUri: base, project, repositoryId, pull, commit: env['SYSTEM_PULLREQUEST_SOURCECOMMITID'] ?? env['BUILD_SOURCEVERSION'] ?? '', runUrl };
}

/** The target branch of the pull request as a remote-tracking ref (refs/heads/main → origin/main). */
export function azureBase(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const branch = env['SYSTEM_PULLREQUEST_TARGETBRANCH'];
    return branch ? `origin/${branch.replace(/^refs\/heads\//, '')}` : undefined;
}

/** The status's description: the counts of the findings, and how many fail the check. */
export function azureDescription(counts: { error: number; warning: number; info: number }, failing: number): string {
    const found = `${counts.error} errors, ${counts.warning} warnings, ${counts.info} notes on the changed lines`;
    return failing ? `${found}; ${failing} fail the check` : found;
}

interface AzureApi {
    call(method: string, path: string, body?: unknown): Promise<Response>;
}

function azureApi(target: AzureTarget, fetchImpl: typeof fetch): AzureApi {
    const base = `${target.collectionUri}${encodeURIComponent(target.project)}/_apis/git/repositories/${encodeURIComponent(target.repositoryId)}/pullRequests/${target.pull}`;
    const headers = { authorization: `Bearer ${target.token}`, accept: 'application/json', 'content-type': 'application/json' };
    return {
        call: (method, path, body) => fetchImpl(`${base}${path}${path.includes('?') ? '&' : '?'}api-version=${API_VERSION}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    };
}

async function expectOk(res: Response, what: string): Promise<Response> {
    if (!res.ok) throw new Error(`Azure DevOps refused ${what}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    return res;
}

/**
 * Posts the review: threads for findings not reported before on this pull request, a reply and the
 * status "fixed" on earlier threads whose finding is gone, the summary thread (edited in place), and
 * the status of the iteration that was analysed.
 */
export async function publishAzureReview(target: AzureTarget, review: AzureReview, fetchImpl: typeof fetch = fetch): Promise<AzurePublishResult> {
    const api = azureApi(target, fetchImpl);
    const iteration = await analysedIteration(api, target);
    const threads = ((await (await expectOk(await api.call('GET', '/threads'), 'the threads')).json()) as { value?: AzureThread[] }).value ?? [];
    const reported = reportedThreads(threads);
    const current = new Set(review.keys);
    const fresh = review.comments.filter(c => !reported.has(c.key));
    const gone = [...reported].filter(([key, t]) => !current.has(key) && isActive(t));
    const short = target.commit.slice(0, 7);
    for (const [, t] of gone) await closeThread(api, t, short);
    const refused = await postThreads(api, fresh);
    const status = `\n\n<sub>At ${short}: ${fresh.length - refused.length} new, ${review.comments.length - fresh.length} already reported, ${gone.length} no longer reported since the last review.</sub>`;
    await upsertSummary(api, threads, `${review.summary}${foldedMarkdown(refused)}${status}\n\n${marker(SUMMARY)}`);
    await postStatus(api, target, iteration, review.state, review.description);
    return { posted: fresh.length - refused.length, alreadyReported: review.comments.length - fresh.length, fixed: gone.length, folded: refused.length };
}

/** Posts only the status, e.g. `error` when the review itself could not run. */
export async function publishAzureStatus(target: AzureTarget, state: AzureState, description: string, fetchImpl: typeof fetch = fetch): Promise<void> {
    const api = azureApi(target, fetchImpl);
    await postStatus(api, target, await analysedIteration(api, target), state, description);
}

interface AzureIteration {
    id: number;
    sourceRefCommit?: { commitId?: string };
}

/**
 * The iteration (push) of the pull request whose source commit is the one analysed. Its status is
 * that revision's: a slower run for an older push cannot stand for a newer one, and a policy expires
 * it when the source branch changes.
 */
async function analysedIteration(api: AzureApi, target: AzureTarget): Promise<number> {
    const iterations = ((await (await expectOk(await api.call('GET', '/iterations'), 'the iterations')).json()) as { value?: AzureIteration[] }).value ?? [];
    const commit = target.commit.toLowerCase();
    const match = commit ? iterations.filter(i => i.sourceRefCommit?.commitId?.toLowerCase() === commit).at(-1) : undefined;
    if (!match) throw new Error(`no iteration of pull request ${target.pull} has the source commit ${target.commit || '(none: SYSTEM_PULLREQUEST_SOURCECOMMITID is not set)'}, so no status was posted`);
    return match.id;
}

/** ProvenFlow's finding threads of the pull request, by the key in their first comment. */
function reportedThreads(threads: AzureThread[]): Map<string, AzureThread> {
    return byCommentKey(
        threads.flatMap(t => {
            const key = t.isDeleted ? undefined : commentKey(t.comments?.[0]?.content ?? '');
            return key && key !== SUMMARY ? [{ key, line: t.threadContext?.rightFileStart?.line ?? 0, order: t.id, item: t }] : [];
        })
    );
}

/** Active (or pending) threads: those not yet resolved by anyone. */
function isActive(t: AzureThread): boolean {
    return t.status === undefined || t.status === 'active' || t.status === 'pending' || t.status === 1 || t.status === 6;
}

async function closeThread(api: AzureApi, t: AzureThread, short: string): Promise<void> {
    await expectOk(await api.call('POST', `/threads/${t.id}/comments`, { parentCommentId: t.comments?.[0]?.id ?? 1, content: `✓ No longer reported at ${short}.`, commentType: 1 }), 'a reply');
    await expectOk(await api.call('PATCH', `/threads/${t.id}`, { status: 'fixed' }), 'a thread status');
}

/** One thread per new finding, on its line of the new file; returns the comments Azure DevOps refused. */
async function postThreads(api: AzureApi, fresh: ReviewComment[]): Promise<ReviewComment[]> {
    const refused: ReviewComment[] = [];
    for (const c of fresh) {
        const start = c.start_line ?? c.line;
        const threadContext = { filePath: `/${c.path}`, rightFileStart: { line: start, offset: 1 }, rightFileEnd: { line: c.line, offset: 1 } };
        const res = await api.call('POST', '/threads', { comments: [{ parentCommentId: 0, content: azureMarkdown(c.body), commentType: 1 }], status: 'active', threadContext });
        if (res.status >= 400 && res.status < 500) refused.push(c);
        else await expectOk(res, `a thread on ${c.path}:${c.line}`);
    }
    return refused;
}

/** A GitHub comment as Azure DevOps markdown: suggestions become plain code blocks (Azure has no one-click suggestion). */
export function azureMarkdown(body: string): string {
    return body.replace(/^```suggestion$/gm, '```');
}

function foldedMarkdown(refused: ReviewComment[]): string {
    if (!refused.length) return '';
    return `\n\n**${refused.length} finding(s) on lines Azure DevOps could not attach a thread to:**\n\n${refused.map(c => `**${c.path}:${c.line}**\n\n${azureMarkdown(c.body)}`).join('\n\n---\n\n')}`;
}

/** The one summary thread of the pull request (a thread without a file), its first comment edited on later runs. */
async function upsertSummary(api: AzureApi, threads: AzureThread[], content: string): Promise<void> {
    const previous = threads.find(t => !t.isDeleted && commentKey(t.comments?.[0]?.content ?? '') === SUMMARY);
    const first = previous?.comments?.[0];
    if (previous && first) await expectOk(await api.call('PATCH', `/threads/${previous.id}/comments/${first.id}`, { content }), 'the summary');
    else await expectOk(await api.call('POST', '/threads', { comments: [{ parentCommentId: 0, content, commentType: 1 }], status: 'closed' }), 'the summary');
}

async function postStatus(api: AzureApi, target: AzureTarget, iteration: number, state: AzureState, description: string): Promise<void> {
    const body = { state, description: `ProvenFlow ${PROVENFLOW_VERSION}: ${description}`.slice(0, 400), context: STATUS_CONTEXT, ...(target.runUrl ? { targetUrl: target.runUrl } : {}) };
    await expectOk(await api.call('POST', `/iterations/${iteration}/statuses`, body), `the status of iteration ${iteration}`);
}
