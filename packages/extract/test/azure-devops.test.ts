import { describe, expect, it } from 'vitest';
import { azureBase, azureDescription, azureMarkdown, azureTargetFromEnv, commentKeys, publishAzureReview, publishAzureStatus, reviewComments, type AzureReview, type AzureTarget, type Finding } from '../src/index.js';

const BASE = 'https://dev.azure.com/org/My%20Project/_apis/git/repositories/repo-1/pullRequests/42';

interface Thread {
    id: number;
    status: string;
    comments: { id: number; content: string }[];
    threadContext?: { filePath: string; rightFileStart: { line: number } };
}

/** The pushes of the pull request in the fake: iteration 2 is the run's source commit, 4 a newer push. */
const PUSHES = ['0123456', 'abcdef1234567890', 'f00ba12', 'f01ba12', '9999999'];

/** An Azure DevOps pull request in memory: its iterations, threads and statuses, and every request made. */
function fakeAzure(refuse: (path: string) => boolean = () => false) {
    const threads: Thread[] = [];
    const statuses: { state: string; description: string; targetUrl?: string; context: { name: string }; iteration: number }[] = [];
    const calls: string[] = [];
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
    const fetchImpl = (async (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
        expect(url).toContain('api-version=7.1');
        expect(init?.headers?.authorization).toBe('Bearer token');
        const path = url.replace(BASE, '').replace(/[?&]api-version=7\.1$/, '');
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(init.body) : undefined;
        calls.push(`${method} ${path}`);
        if (method === 'GET' && path === '/threads') return json({ value: threads, count: threads.length });
        if (method === 'POST' && path === '/threads') {
            if (body.threadContext && refuse(body.threadContext.filePath)) return json({ message: 'invalid line' }, 400);
            const thread = { id: threads.length + 1, status: body.status, comments: [{ id: 1, content: body.comments[0].content }], threadContext: body.threadContext };
            threads.push(thread);
            return json(thread);
        }
        const reply = /^\/threads\/(\d+)\/comments$/.exec(path);
        if (method === 'POST' && reply) {
            const t = threads[Number(reply[1]) - 1];
            t.comments.push({ id: t.comments.length + 1, content: body.content });
            return json({});
        }
        const edit = /^\/threads\/(\d+)\/comments\/(\d+)$/.exec(path);
        if (method === 'PATCH' && edit) {
            threads[Number(edit[1]) - 1].comments[Number(edit[2]) - 1].content = body.content;
            return json({});
        }
        const status = /^\/threads\/(\d+)$/.exec(path);
        if (method === 'PATCH' && status) {
            threads[Number(status[1]) - 1].status = body.status;
            return json({});
        }
        if (method === 'GET' && path === '/iterations') return json({ value: PUSHES.map((commitId, i) => ({ id: i + 1, sourceRefCommit: { commitId } })) });
        const iteration = /^\/iterations\/(\d+)\/statuses$/.exec(path);
        if (method === 'POST' && iteration) {
            statuses.push({ ...body, iteration: Number(iteration[1]) });
            return json(body);
        }
        return json({ message: 'not found' }, 404);
    }) as unknown as typeof fetch;
    return { threads, statuses, calls, fetchImpl };
}

const ENV = {
    SYSTEM_ACCESSTOKEN: 'token',
    SYSTEM_COLLECTIONURI: 'https://dev.azure.com/org/',
    SYSTEM_TEAMPROJECT: 'My Project',
    BUILD_REPOSITORY_ID: 'repo-1',
    SYSTEM_PULLREQUEST_PULLREQUESTID: '42',
    SYSTEM_PULLREQUEST_SOURCECOMMITID: 'abcdef1234567890',
    SYSTEM_PULLREQUEST_TARGETBRANCH: 'refs/heads/main',
    BUILD_BUILDID: '7'
};

function finding(line: number, extra: Partial<Finding> = {}): Finding {
    return { rule: 'r', category: 'security', severity: 'error', subject: 's', message: 'm', fix: 'f', loc: { file: 'src/a.ts', line }, source: 'analysis', ...extra };
}

const changed = new Map([['src/a.ts', new Set([4, 11])]]);

function review(findings: Finding[], state: AzureReview['state'] = 'failed'): AzureReview {
    return { summary: '### ProvenFlow review', comments: reviewComments(findings, changed, () => undefined), keys: [...commentKeys(findings).values()], state, description: azureDescription({ error: findings.length, warning: 0, info: 0 }, findings.length) };
}

describe('Azure DevOps pull requests', () => {
    it('reads the pull request of an Azure Pipelines run from its variables', () => {
        expect(azureTargetFromEnv(ENV)).toEqual({ token: 'token', collectionUri: 'https://dev.azure.com/org/', project: 'My Project', repositoryId: 'repo-1', pull: 42, commit: 'abcdef1234567890', runUrl: 'https://dev.azure.com/org/My%20Project/_build/results?buildId=7' });
        expect(azureTargetFromEnv({ ...ENV, SYSTEM_PULLREQUEST_PULLREQUESTID: undefined })).toBeUndefined();
        expect(azureTargetFromEnv({ ...ENV, SYSTEM_ACCESSTOKEN: undefined })).toBeUndefined();
        expect(azureTargetFromEnv({ ...ENV, SYSTEM_COLLECTIONURI: 'https://dev.azure.com/org' })?.collectionUri).toBe('https://dev.azure.com/org/');
        expect(azureBase(ENV)).toBe('origin/main');
        expect(azureBase({})).toBeUndefined();
    });

    it('posts threads only for new findings, closes those fixed, keeps one summary and sets the status', async () => {
        const az = fakeAzure();
        const target = azureTargetFromEnv(ENV)!;
        const leak = finding(4, { rule: 'resource-leak', subject: 'Poller' });
        const inj = finding(11, { rule: 'semgrep:js-command-injection', subject: 'exec' });
        // First run: two threads on their lines, a summary thread, a failed status linking the run.
        expect(await publishAzureReview(target, review([leak, inj]), az.fetchImpl)).toEqual({ posted: 2, alreadyReported: 0, fixed: 0, folded: 0 });
        expect(az.threads.filter(t => t.threadContext).map(t => [t.threadContext!.filePath, t.threadContext!.rightFileStart.line])).toEqual([['/src/a.ts', 4], ['/src/a.ts', 11]]);
        expect(az.threads[0].comments[0].content).toContain('<!-- provenflow:resource-leak|Poller|src/a.ts -->');
        expect(az.statuses[0]).toMatchObject({ state: 'failed', iteration: 2, context: { name: 'provenflow' }, targetUrl: 'https://dev.azure.com/org/My%20Project/_build/results?buildId=7' });
        expect(az.statuses[0].description).toContain('2 errors, 0 warnings, 0 notes on the changed lines; 2 fail the check');
        // Second run, nothing new: no thread posted, the summary edited in place.
        expect(await publishAzureReview(target, review([leak, inj]), az.fetchImpl)).toMatchObject({ posted: 0, alreadyReported: 2, fixed: 0 });
        expect(az.threads).toHaveLength(3);
        // Third run: the leak is fixed, its thread answered and resolved, once.
        expect(await publishAzureReview({ ...target, commit: 'f00ba12' }, review([inj]), az.fetchImpl)).toMatchObject({ posted: 0, fixed: 1 });
        expect(await publishAzureReview({ ...target, commit: 'f01ba12' }, review([inj]), az.fetchImpl)).toMatchObject({ fixed: 0 });
        expect(az.threads[0]).toMatchObject({ status: 'fixed' });
        expect(az.threads[0].comments[1].content).toBe('✓ No longer reported at f00ba12.');
        const summary = az.threads.find(t => !t.threadContext)!;
        expect(summary.comments[0].content).toContain('At f01ba12: 0 new, 1 already reported, 0 no longer reported');
        // Fixed everything: success.
        await publishAzureReview(target, review([], 'succeeded'), az.fetchImpl);
        expect(az.statuses.at(-1)).toMatchObject({ state: 'succeeded' });
        expect(az.statuses.map(st => st.iteration)).toEqual([2, 2, 3, 4, 2]);
        expect(az.calls.filter(c => c.startsWith('POST /iterations/'))).toHaveLength(5);
    });

    it('folds the findings Azure DevOps cannot attach to a line into the summary', async () => {
        const az = fakeAzure(path => path === '/src/a.ts');
        const result = await publishAzureReview(azureTargetFromEnv(ENV)!, review([finding(4)]), az.fetchImpl);
        expect(result).toMatchObject({ posted: 0, folded: 1 });
        expect(az.threads).toHaveLength(1);
        expect(az.threads[0].comments[0].content).toContain('1 finding(s) on lines Azure DevOps could not attach a thread to');
    });

    it('posts an error status on its own, and turns suggestions into code blocks', async () => {
        const az = fakeAzure();
        await publishAzureStatus(azureTargetFromEnv(ENV)!, 'error', 'the analysis failed', az.fetchImpl);
        expect(az.statuses).toEqual([expect.objectContaining({ state: 'error', iteration: 2 })]);
        expect(azureMarkdown('a\n```suggestion\nx\n```')).toBe('a\n```\nx\n```');
    });

    it('matches threads of earlier versions that share one plain marker, one by one', async () => {
        const target = azureTargetFromEnv(ENV)!;
        const findings = [finding(4, { subject: 'x' }), finding(11, { subject: 'x' })];
        const legacy = () => {
            const az = fakeAzure();
            for (const line of [11, 4]) az.threads.push({ id: az.threads.length + 1, status: 'active', comments: [{ id: 1, content: 'm\n\n<!-- provenflow:r|x|src/a.ts -->' }], threadContext: { filePath: '/src/a.ts', rightFileStart: { line } } });
            return az;
        };
        const unchanged = legacy();
        expect(await publishAzureReview(target, review(findings), unchanged.fetchImpl)).toMatchObject({ posted: 0, alreadyReported: 2, fixed: 0 });
        const gone = legacy();
        expect(await publishAzureReview(target, review([], 'succeeded'), gone.fetchImpl)).toMatchObject({ posted: 0, fixed: 2 });
        expect(gone.threads.slice(0, 2).map(t => t.status)).toEqual(['fixed', 'fixed']);
    });

    it('posts no status for a commit that is not one of the pull request\'s pushes', async () => {
        const az = fakeAzure();
        const target = { ...azureTargetFromEnv(ENV)!, commit: 'deadbeef' };
        await expect(publishAzureReview(target, review([finding(4)]), az.fetchImpl)).rejects.toThrow(/no iteration of pull request 42 has the source commit deadbeef/);
        await expect(publishAzureStatus({ ...target, commit: '' }, 'error', 'x', az.fetchImpl)).rejects.toThrow(/SYSTEM_PULLREQUEST_SOURCECOMMITID is not set/);
        expect(az.statuses).toEqual([]);
        expect(az.threads).toEqual([]);
    });
});
