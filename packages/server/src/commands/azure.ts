/** `pflow review --azure`: the review posted to an Azure DevOps pull request from an Azure Pipelines run. */
import { azureDescription, azureTargetFromEnv, commentKeys, publishAzureReview, publishAzureStatus, type ReviewComment, type ReviewRun } from '@provenflow/extract';

/** Posts the review's threads, summary and status; exit 1 outside an Azure Pipelines pull-request run, or when posting fails. */
export async function postToAzure(run: ReviewRun, summary: string, comments: ReviewComment[]): Promise<number> {
    const target = azureTargetFromEnv();
    if (!target) {
        console.error('--azure: not in an Azure Pipelines pull-request run (SYSTEM_ACCESSTOKEN, SYSTEM_COLLECTIONURI, SYSTEM_TEAMPROJECT, BUILD_REPOSITORY_ID and SYSTEM_PULLREQUEST_PULLREQUESTID are needed; map System.AccessToken in the step\'s env).');
        return 1;
    }
    const count = (s: 'error' | 'warning' | 'info') => run.relevant.filter(f => f.severity === s).length;
    const description = azureDescription({ error: count('error'), warning: count('warning'), info: count('info') }, run.failing.length);
    try {
        const posted = await publishAzureReview(target, { summary, comments, keys: [...commentKeys(run.relevant).values()], state: run.failing.length ? 'failed' : 'succeeded', description });
        console.log(`Azure DevOps review: ${posted.posted} new thread(s), ${posted.alreadyReported} already reported, ${posted.fixed} no longer reported${posted.folded ? `, ${posted.folded} folded into the summary` : ''}.`);
        return 0;
    } catch (error) {
        // A build validation must not pass when the status and threads it asked for were never posted.
        console.error(`error: the review could not be posted to Azure DevOps: ${(error as Error).message}`);
        await publishAzureStatus(target, 'error', `the review could not be posted: ${(error as Error).message}`.slice(0, 200)).catch(() => undefined);
        return 1;
    }
}
