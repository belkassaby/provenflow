/**
 * `pflow calibrate-review`: the review learns from what people answered and what was fixed.
 *
 * - Rules: from the answers to findings of the running minor version (provenflow-feedback.json), a
 *   rule whose findings were mostly false positives, or whose real findings were mostly set aside,
 *   goes to `review.rules` as `summary` (the same thresholds as placeFindings, so the config states
 *   what the review would do anyway, and keeps doing it after the labels change). A rule the config
 *   keeps `inline` is left alone.
 * - Preconditions: a finding answered as a false positive that the analysis still reports gets an
 *   `ignore` entry for that rule, subject and file only, so the rule stops applying there and keeps
 *   applying everywhere else.
 * - Exemplars: verified patches of earlier runs (report.json in `.provenflow/extract/`), the ones
 *   whose finding was later answered as fixed first, become few-shot examples by language and rule
 *   for the LLM's fixes (`.provenflow/exemplars.json`). An exemplar only shows the LLM a change that
 *   passed the checks before; its own change is verified by them all the same.
 */
import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { IgnoreRule, ProvenflowConfig, ReviewConfig } from './config.js';
import { findingKey } from './incremental.js';
import type { Finding } from './models.js';
import { labelRows, type LabelRow, type ReviewLabel } from './review-feedback.js';
import { firstSentence, ignoreEntry, ruleStanding } from './review-placement.js';
import { PROVENFLOW_VERSION, sameMinor } from './version.js';

export const EXEMPLARS_FILE = join('.provenflow', 'exemplars.json');
const MAX_DIFF = 3000;
const PER_RULE = 2;

export interface RuleCalibration extends LabelRow {
    action: 'summary' | 'keep';
    reason: string;
}

export interface Exemplar {
    rule: string;
    language: string;
    file: string;
    subject: string;
    message: string;
    diff: string;
    by?: string;
    /** The finding was answered as fixed in a review (not only verified by the checks). */
    accepted: boolean;
}

export interface Calibration {
    /** The ProvenFlow version whose answers count for the rules. */
    version: string;
    rules: RuleCalibration[];
    /** `ignore` entries for findings answered as false positives and still reported. */
    ignore: IgnoreRule[];
    exemplars: Exemplar[];
}

/** The calibration of a review from the answers to it, the findings it still reports and the patches of earlier runs. */
export function calibrateReview(labels: ReviewLabel[], config: ProvenflowConfig, findings: Finding[], patched: Finding[] = findings, version = PROVENFLOW_VERSION): Calibration {
    return {
        version,
        rules: calibrateRules(labels.filter(l => sameMinor(l.version, version)), config.review ?? {}),
        ignore: disputedIgnores(labels, findings, config.ignore ?? []),
        exemplars: exemplarsOf(patched, labels)
    };
}

/** Each answered rule, and whether its findings go to the summary. */
export function calibrateRules(labels: ReviewLabel[], review: ReviewConfig): RuleCalibration[] {
    return labelRows(labels).map(row => {
        const reason = ruleStanding(row, review);
        if (review.rules?.[row.rule] === 'inline') return { ...row, action: 'keep', reason: 'review.rules keeps it inline' };
        if (reason) return { ...row, action: 'summary', reason };
        return { ...row, action: 'keep', reason: `${row.labelled} answer(s): not enough against it` };
    });
}

/** `ignore` entries for the findings answered as false positives that are still reported and not ignored yet. */
function disputedIgnores(labels: ReviewLabel[], findings: Finding[], ignored: IgnoreRule[]): IgnoreRule[] {
    const reported = new Set(findings.map(findingKey));
    const known = new Set(ignored.map(ignoreKey));
    const entries = new Map<string, IgnoreRule>();
    for (const l of labels) {
        if (l.verdict !== 'false-positive' || !reported.has(l.key)) continue;
        const entry = ignoreEntry(l.key, `${firstSentence(l.reply)}${l.pull ? ` (#${l.pull})` : ''}`);
        if (!known.has(ignoreKey(entry))) entries.set(ignoreKey(entry), entry);
    }
    return [...entries.values()];
}

function ignoreKey(i: IgnoreRule): string {
    return `${i.rule}|${i.subject ?? ''}|${i.file ?? ''}`;
}

/** The language an exemplar is for, from the file's extension (JavaScript and TypeScript together). */
export function exemplarLanguage(file: string): string {
    const ext = extname(file).slice(1).toLowerCase();
    return /^(m|c)?(j|t)sx?$/.test(ext) ? 'typescript' : ext;
}

/** Verified patches as exemplars: per language and rule, those answered as fixed first, then the shortest. */
export function exemplarsOf(findings: Finding[], labels: ReviewLabel[]): Exemplar[] {
    const fixed = new Set(labels.filter(l => l.verdict === 'fixed').map(l => l.key));
    const candidates = findings
        .filter(f => f.loc && f.suggestedPatch?.verified && f.suggestedPatch.diff.length <= MAX_DIFF)
        .map(f => ({
            rule: f.rule,
            language: exemplarLanguage(f.loc!.file),
            file: f.loc!.file,
            subject: f.subject,
            message: f.message,
            diff: f.suggestedPatch!.diff,
            by: f.suggestedPatch!.by,
            accepted: fixed.has(findingKey(f))
        }))
        .sort((a, b) => Number(b.accepted) - Number(a.accepted) || a.diff.length - b.diff.length);
    const taken = new Map<string, number>();
    const unique = new Set<string>();
    return candidates.filter(e => {
        const group = `${e.language}|${e.rule}`;
        if (unique.has(e.diff) || (taken.get(group) ?? 0) >= PER_RULE) return false;
        unique.add(e.diff);
        taken.set(group, (taken.get(group) ?? 0) + 1);
        return true;
    });
}

/** The findings of an earlier run's report.json (empty when there is none). */
export function reportFindings(path: string): Finding[] {
    const file = path.endsWith('.json') ? path : join(path, 'report.json');
    if (!existsSync(file)) return [];
    const report = JSON.parse(readFileSync(file, 'utf8')) as { findings?: Finding[] };
    return report.findings ?? [];
}

/** The exemplars written by `pflow calibrate-review` (none when it has not run). */
export function readExemplars(root: string): Exemplar[] {
    const file = join(root, EXEMPLARS_FILE);
    if (!existsSync(file)) return [];
    try {
        return (JSON.parse(readFileSync(file, 'utf8')) as { exemplars?: Exemplar[] }).exemplars ?? [];
    } catch {
        return [];
    }
}

/** The exemplars for one finding: its rule in its language. */
export function exemplarsFor(exemplars: Exemplar[], f: Finding): Exemplar[] {
    if (!f.loc) return [];
    const language = exemplarLanguage(f.loc.file);
    return exemplars.filter(e => e.rule === f.rule && e.language === language).slice(0, PER_RULE);
}

/** The exemplars as lines of a fix prompt. */
export function exemplarPrompt(exemplars: Exemplar[]): string[] {
    if (exemplars.length === 0) return [];
    return [
        `Earlier fixes of this rule in this project that passed the same checks${exemplars.some(e => e.accepted) ? ' (and were accepted in review)' : ''}; follow their approach where it fits:`,
        ...exemplars.map(e => `--- ${e.file}: ${e.subject}\n${e.diff}`)
    ];
}

/**
 * The config with the calibration applied: demoted rules to `review.rules` (an explicit setting is
 * kept) and the new `ignore` entries. Works on the config file's own JSON, so nothing else changes.
 */
export function applyCalibration(raw: Record<string, unknown>, c: Calibration): Record<string, unknown> {
    const review = { ...((raw['review'] as ReviewConfig | undefined) ?? {}) };
    const rules = { ...(review.rules ?? {}) };
    for (const r of c.rules) if (r.action === 'summary' && !rules[r.rule]) rules[r.rule] = 'summary';
    const ignore = [...((raw['ignore'] as IgnoreRule[] | undefined) ?? []), ...c.ignore];
    return { ...raw, review: { ...review, rules }, ...(ignore.length ? { ignore } : {}) };
}

export function calibrationMarkdown(c: Calibration): string {
    const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : '-');
    return [
        `## Review calibration (answers to ProvenFlow ${c.version.replace(/\.\d+$/, '.x')})`,
        '',
        ...(c.rules.length
            ? ['| rule | answered | false positive | fixed | declined | real of decided | fixed of real | action |', '| --- | --- | --- | --- | --- | --- | --- | --- |', ...c.rules.map(r => `| ${r.rule} | ${r.labelled} | ${r.falsePositive} | ${r.fixed} | ${r.declined} | ${pct(r.fixed, r.fixed + r.falsePositive)} | ${pct(r.fixed, r.fixed + r.declined)} | ${r.action === 'summary' ? `**summary**: ${r.reason}` : r.reason} |`)]
            : ['No answers to findings of this version yet (`pflow feedback` collects them).']),
        '',
        `${c.ignore.length} finding(s) answered as false positives are still reported${c.ignore.length ? ': an `ignore` entry each narrows its rule there' : ''}.`,
        `${c.exemplars.length} exemplar(s) for the LLM's fixes (${c.exemplars.filter(e => e.accepted).length} accepted in review), by language and rule.`,
        ''
    ].join('\n');
}
