/** `pflow feedback <owner/repo>`: the verdicts people gave in replies to ProvenFlow's review comments, as a file; `pflow calibrate-review`: what they say for later reviews. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
    applyCalibration,
    calibrateReview,
    calibrationMarkdown,
    CONFIG_FILE,
    EXEMPLARS_FILE,
    FEEDBACK_FILE,
    harvestFeedback,
    labelRows,
    labelsMarkdown,
    loadConfig,
    mergeFeedback,
    PROVENFLOW_VERSION,
    readFeedback,
    reportFindings,
    sameMinor,
    type ReviewFeedback
} from '@provenflow/extract';
import type { Values } from './shared.js';

/** GITHUB_TOKEN or GH_TOKEN, else the GitHub CLI's token. */
function githubToken(): string | undefined {
    const token = process.env['GITHUB_TOKEN'] ?? process.env['GH_TOKEN'];
    if (token) return token;
    const gh = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8' });
    return gh.status === 0 ? gh.stdout.trim() || undefined : undefined;
}

export async function feedbackCommand(values: Values, args: string[]): Promise<number> {
    const repository = args[0];
    if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) {
        console.error('pflow feedback <owner/repo> [-o provenflow-feedback.json] [--max N]: give the repository whose pull requests to read.');
        return 2;
    }
    const token = githubToken();
    if (!token) {
        console.error('pflow feedback needs a GitHub token: set GITHUB_TOKEN, or log in with `gh auth login`.');
        return 2;
    }
    const output = values.output ?? FEEDBACK_FILE;
    const previous = existsSync(output) ? (JSON.parse(readFileSync(output, 'utf8')) as ReviewFeedback) : undefined;
    const harvested = await harvestFeedback(repository, token, { limit: values.max ? Number(values.max) : undefined, apiUrl: process.env['GITHUB_API_URL'] });
    const feedback = mergeFeedback(previous, harvested);
    writeFileSync(output, `${JSON.stringify(feedback, null, 2)}\n`);
    const unclear = feedback.labels.filter(l => l.verdict === 'unclear').length;
    console.log(labelsMarkdown(repository, labelRows(feedback.labels)));
    console.log(`${feedback.labels.length} answered finding(s) in ${output}${previous ? ` (${feedback.labels.length - previous.labels.length} new)` : ''}.${unclear ? ` ${unclear} reply(ies) could not be classified: set their "verdict" by hand.` : ''}`);
    const current = feedback.labels.filter(l => sameMinor(l.version, PROVENFLOW_VERSION)).length;
    console.log(`${current} of them answer findings of ProvenFlow ${PROVENFLOW_VERSION.replace(/\.\d+$/, '.x')}: only those move a rule to the summary of later reviews; any answer as a false positive keeps its own finding there.`);
    return 0;
}

/**
 * `pflow calibrate-review <dir>`: from the answers (the feedback file) and the reports of earlier
 * runs (`.provenflow/extract` by default; the first is the current one), the rules to send to the
 * summary, the `ignore` entries for disputed findings still reported, and the exemplars for the
 * LLM's fixes. The exemplars are always written; --write also changes provenflow.config.json.
 */
export async function calibrateReviewCommand(dir: string, values: Values): Promise<number> {
    const config = loadConfig(dir, values.config);
    const feedback = readFeedback(dir, values.feedback ?? config.review?.feedback ?? FEEDBACK_FILE);
    const reports = (values.report?.length ? values.report : [join(dir, '.provenflow', 'extract')]).map(r => reportFindings(r));
    if (!feedback && reports.every(r => r.length === 0)) {
        console.error(`pflow calibrate-review: no answers (${values.feedback ?? FEEDBACK_FILE}; pflow feedback collects them) and no report.json (pflow extract writes one).`);
        return 2;
    }
    const calibration = calibrateReview(feedback?.labels ?? [], config, reports[0] ?? [], reports.flat());
    const exemplars = join(dir, EXEMPLARS_FILE);
    mkdirSync(dirname(exemplars), { recursive: true });
    writeFileSync(exemplars, `${JSON.stringify({ version: calibration.version, exemplars: calibration.exemplars }, null, 2)}\n`);
    console.log(calibrationMarkdown(calibration));
    if (values.write) {
        const file = values.config ?? join(dir, CONFIG_FILE);
        const raw = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
        writeFileSync(file, `${JSON.stringify(applyCalibration(raw, calibration), null, 2)}\n`);
        console.log(`Wrote the rules and ignore entries to ${file}; the exemplars to ${exemplars}.`);
    } else {
        console.log(`Wrote the exemplars to ${exemplars}. --write also adds the rules and ignore entries to the config.`);
    }
    return 0;
}
