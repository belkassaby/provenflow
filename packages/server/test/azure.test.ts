import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReviewRun } from '@provenflow/extract';
import { postToAzure } from '../src/commands/azure.js';

const ENV = {
    SYSTEM_ACCESSTOKEN: 'token',
    SYSTEM_COLLECTIONURI: 'https://dev.azure.com/org/',
    SYSTEM_TEAMPROJECT: 'project',
    BUILD_REPOSITORY_ID: 'repo-1',
    SYSTEM_PULLREQUEST_PULLREQUESTID: '42',
    SYSTEM_PULLREQUEST_SOURCECOMMITID: 'abcdef1234567890'
};

const run = { relevant: [], failing: [] } as unknown as ReviewRun;

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('pflow review --azure', () => {
    it('fails when the review cannot be posted, after trying to post the error status', async () => {
        for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
        const calls: string[] = [];
        // The build service lacks "Contribute to pull requests": every call is refused.
        vi.stubGlobal('fetch', async (url: string, init?: { method?: string }) => {
            calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname.replace(/^.*\/pullRequests\/42/, '')}`);
            return new Response('{"message":"TF401027: You need the Git \'PullRequestContribute\' permission"}', { status: 403 });
        });
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        expect(await postToAzure(run, '### ProvenFlow review', [])).toBe(1);
        expect(calls).toEqual(['GET /iterations', 'GET /iterations']);
        expect(errors.mock.calls.flat().join('\n')).toMatch(/could not be posted to Azure DevOps: Azure DevOps refused the iterations: HTTP 403/);
    });

    it('fails outside an Azure Pipelines pull-request run', async () => {
        vi.stubEnv('SYSTEM_ACCESSTOKEN', '');
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        expect(await postToAzure(run, '', [])).toBe(1);
    });
});
