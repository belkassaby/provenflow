/**
 * Where a review puts each finding: an inline comment, or only a line in the summary. A comment on
 * the diff asks the author to act; a finding people already answered as a false positive, or one
 * of a rule whose findings were mostly answered so, should not ask again. The verdicts come from the
 * feedback file (`pflow feedback`) and from the replies on the pull request itself.
 */
import type { IgnoreRule, ReviewConfig } from './config.js';
import { findingKey } from './incremental.js';
import type { Finding } from './models.js';
import { fixedShare, labelRows, rulePrecision, type LabelRow, type ReviewFeedback, type ReviewLabel } from './review-feedback.js';
import { PROVENFLOW_VERSION, sameMinor } from './version.js';

export const DEFAULT_MIN_PRECISION = 0.5;
export const DEFAULT_MIN_ANSWERS = 5;
export const DEFAULT_MIN_FIXED = 0.5;

export interface Placement {
    inline: Finding[];
    /** Findings left out of the inline comments, and why. */
    summary: Array<{ finding: Finding; reason: string }>;
}

/**
 * Inline unless the config says summary, the finding was answered as a false positive (by any
 * version), or its rule was mostly answered so, or its real findings mostly set aside, in answers to
 * findings of `version`'s minor version: a release that changes a rule starts it again with a clean slate.
 */
export function placeFindings(findings: Finding[], feedback: ReviewFeedback | undefined, config: ReviewConfig = {}, version = PROVENFLOW_VERSION): Placement {
    const disputed = new Map((feedback?.labels ?? []).filter(l => l.verdict === 'false-positive').map(l => [l.key, l]));
    const lowRules = lowPrecisionRules((feedback?.labels ?? []).filter(l => sameMinor(l.version, version)), config);
    const placement: Placement = { inline: [], summary: [] };
    for (const f of findings) {
        const reason = summaryReason(f, disputed.get(findingKey(f)), lowRules.get(f.rule), config);
        if (reason) placement.summary.push({ finding: f, reason });
        else placement.inline.push(f);
    }
    return placement;
}

function summaryReason(f: Finding, disputed: ReviewLabel | undefined, low: string | undefined, config: ReviewConfig): string | undefined {
    if (config.rules?.[f.rule] === 'inline') return undefined;
    if (config.rules?.[f.rule] === 'summary') return 'review.rules sends this rule to the summary';
    if (disputed) return `answered as a false positive${disputed.pull ? ` in #${disputed.pull}` : ''}${disputed.url ? ` ([reply](${disputed.url}))` : ''}`;
    return low;
}

/**
 * Rules whose answered findings were real less often than `minPrecision`, or whose real findings
 * were fixed less often than `minFixed`, with the reason they go to the summary.
 */
function lowPrecisionRules(labels: ReviewLabel[], config: ReviewConfig): Map<string, string> {
    const low = new Map<string, string>();
    for (const row of labelRows(labels)) {
        const reason = ruleStanding(row, config);
        if (reason) low.set(row.rule, reason);
    }
    return low;
}

/** Why a rule's findings go to the summary, from the answers to them (one row of labelRows), or undefined when they stay inline. */
export function ruleStanding(row: LabelRow, config: ReviewConfig = {}): string | undefined {
    const minAnswers = config.minAnswers ?? DEFAULT_MIN_ANSWERS;
    const precision = rulePrecision(row, minAnswers);
    const fixed = fixedShare(row, minAnswers);
    if (precision !== undefined && precision < (config.minPrecision ?? DEFAULT_MIN_PRECISION)) {
        return `${row.rule}: ${Math.round(precision * 100)}% of its answered findings in this version were real`;
    }
    if (fixed !== undefined && fixed < (config.minFixed ?? DEFAULT_MIN_FIXED)) {
        return `${row.rule}: ${Math.round(fixed * 100)}% of its real findings answered in this version were fixed, the rest set aside`;
    }
    return undefined;
}

export function placementMarkdown(summary: Placement['summary']): string {
    if (summary.length === 0) return '';
    const rows = summary.map(({ finding: f, reason }) => `- \`${f.loc ? `${f.loc.file}:${f.loc.line}` : f.subject}\` **${f.rule}** · ${f.subject}: ${reason}.`);
    return `\n\n<details><summary>${summary.length} finding(s) not commented inline</summary>\n\n${rows.join('\n')}\n\n</details>`;
}

/** The `ignore` entry of provenflow.config.json that silences one finding (rule|subject|file). */
export function ignoreEntry(key: string, reason: string): IgnoreRule {
    const [rule, ...rest] = key.split('|');
    const file = rest.length > 1 ? rest.pop() : undefined;
    return { rule, subject: rest.join('|'), ...(file ? { file } : {}), reason };
}

/** Findings answered as false positives on this pull request and still reported, with the `ignore` entries that accept them. */
export function disputedMarkdown(labels: ReviewLabel[], current: Set<string>): string {
    const open = labels.filter(l => l.verdict === 'false-positive' && current.has(l.key));
    if (open.length === 0) return '';
    const entries = open.map(l => ignoreEntry(l.key, firstSentence(l.reply)));
    return [
        '',
        '',
        `<details><summary>${open.length} finding(s) answered as false positives on this pull request</summary>`,
        '',
        'They are not commented on again here. If the answer holds, add these entries to `ignore` in provenflow.config.json (and run `pflow feedback` so that later pull requests learn from them):',
        '',
        '```json',
        JSON.stringify(entries, null, 2),
        '```',
        '',
        '</details>'
    ].join('\n');
}

/** The first sentence of a reply, at most 240 characters: the reason of an `ignore` entry. */
export function firstSentence(text: string): string {
    const first = text.trim().split(/(?<=[.!?])\s/)[0] ?? '';
    return first.length > 240 ? `${first.slice(0, 237)}...` : first;
}
