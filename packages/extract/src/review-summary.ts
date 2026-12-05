/**
 * An opt-in summary of a change, written by an LLM, for the review's summary comment: what the
 * change does (grouped by area), whether it matches its stated intent (the pull request's title and
 * description, its linked issues, or the commit messages), and which of the review's findings
 * relate to which change. It is never a finding: it does not add findings, does not change which
 * findings fail the check, and is left out (with a note) when no LLM is configured or the call fails.
 *
 * The prompt is bounded: the diff (cut at a stated limit, with the full list of changed files), the
 * stated intent and the findings' one-line summaries; never the repository. Files the config
 * excludes, and files that usually hold secrets, are named but their content is not sent. In the
 * other files, a hunk with a secret that `hardcoded-secret` recognises, on an added, removed or
 * context line, is replaced by a note, and the secret is masked wherever else it appears.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { formatLocation } from './ir.js';
import { jsonIn } from './llm.js';
import type { LlmProvider } from './llm-types.js';
import type { Finding } from './models.js';
import { matchesAny } from './scan.js';
import { secretsIn } from './security/index.js';

/** Characters of diff sent by default. */
export const SUMMARY_DIFF_LIMIT = 40_000;
/** Findings listed in the prompt, at most. */
const MAX_FINDINGS = 40;
const MAX_INTENT = 4_000;
const MAX_ISSUES = 3;
const MAX_ISSUE_TEXT = 2_000;
const MAX_ITEMS = 8;
const MAX_ITEM_TEXT = 300;

/** Files whose content is never sent, whatever the config says (their names are). */
export const SECRET_FILES = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/id_rsa*', '**/id_ed25519*', '**/.npmrc', '**/.pypirc', '**/credentials*', '**/secrets.*'];

/** What the change says it does. */
export interface ChangeIntent {
    /** Where it comes from. */
    source: 'pull request' | 'commits' | 'none';
    title?: string;
    body?: string;
    /** Linked issues ("Fixes #12"), title and text. */
    issues: string[];
}

/** The diff as sent: whole files in order until the limit, the last one cut. */
export interface BoundedDiff {
    text: string;
    /** Every changed file, sent or not. */
    files: string[];
    /** Changed files whose content was not sent (config `exclude`, secrets). */
    withheld: string[];
    /** Changed files sent without their hunks that hold a secret. */
    redacted: string[];
    /** Changed files whose content was cut or left out at the limit. */
    cut: string[];
    /** Characters of diff (of the files that may be sent), and how many were sent. */
    total: number;
    sent: number;
    limit: number;
}

export interface ChangeSummary {
    /** The provider and model, e.g. `anthropic:claude-sonnet-5`. */
    model: string;
    areas: Array<{ area: string; changes: string[] }>;
    intent: {
        /** How the diff compares with the stated intent. */
        match: 'matches' | 'partly' | 'differs' | 'no stated intent' | 'unclear';
        source: ChangeIntent['source'];
        /** Changes the description does not mention. */
        unmentioned: string[];
        /** Stated goals the diff does not touch. */
        untouched: string[];
    };
    /** Findings of the review (only those it was given) and the change each belongs to. */
    related: Array<{ finding: Finding; change: string }>;
    diff: Pick<BoundedDiff, 'files' | 'withheld' | 'redacted' | 'cut' | 'total' | 'sent' | 'limit'>;
}

// ------------------------------------------------------------------- the diff

/** The diff between `base` and the working tree, with 3 lines of context. */
export function gitDiffText(root: string, base: string): string {
    const r = spawnSync('git', ['diff', '--no-color', '--no-ext-diff', '--relative', '--unified=3', base, '--'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git diff ${base} failed: ${r.stderr.trim()}`);
    return r.stdout;
}

/** The diff split per file (`diff --git` sections), with the file each is about. */
function fileSections(diff: string): Array<{ file: string; text: string }> {
    const sections: Array<{ file: string; text: string }> = [];
    for (const part of diff.split(/^(?=diff --git )/m)) {
        if (!part.trim()) continue;
        const file = /^\+\+\+ b\/(.+)$/m.exec(part)?.[1] ?? /^--- a\/(.+)$/m.exec(part)?.[1] ?? /^diff --git a\/\S+ b\/(.+)$/m.exec(part)?.[1] ?? '?';
        sections.push({ file: file.trim(), text: part });
    }
    return sections;
}

const HUNK_WITHHELD = '[hunk not sent: it holds a secret]';

/** A hunk's old and new sides, its lines without their -, + or space prefix, and the function heading git puts after its range. */
function hunkTexts(hunk: string): { range: string; texts: string[] } {
    const [first, ...lines] = hunk.split('\n');
    const range = /^@@ [^@]* @@/.exec(first)?.[0] ?? '@@';
    const side = (keep: string) => lines.filter(l => l[0] === ' ' || l[0] === keep).map(l => l.slice(1)).join('\n');
    return { range, texts: [side('-'), side('+'), first.slice(range.length)] };
}

/** A file's section with each hunk that holds a secret (added, removed or context) replaced by a note, and those secrets masked elsewhere. */
function withoutSecrets(section: { file: string; text: string }): { file: string; text: string; redacted: boolean } {
    const [header, ...hunks] = section.text.split(/^(?=@@ )/m);
    const found = new Set<string>();
    const kept = hunks.map(hunk => {
        const { range, texts } = hunkTexts(hunk);
        const secrets = texts.flatMap(text => secretsIn(section.file, text));
        secrets.forEach(secret => found.add(secret));
        return secrets.length ? `${range}\n${HUNK_WITHHELD}\n` : hunk;
    });
    if (!found.size) return { ...section, redacted: false };
    let text = header + kept.join('');
    for (const secret of found) text = text.split(secret).join('[secret]');
    return { file: section.file, text, redacted: true };
}

/**
 * The diff cut to `limit` characters; withheld files (globs in `exclude` and secrets) are named only,
 * and hunks with a secret are left out of the others.
 */
export function boundDiff(diff: string, limit = SUMMARY_DIFF_LIMIT, exclude: string[] = []): BoundedDiff {
    const sections = fileSections(diff);
    const hidden = (file: string) => matchesAny(file, [...exclude, ...SECRET_FILES]);
    const allowed = sections.filter(s => !hidden(s.file)).map(withoutSecrets);
    const total = allowed.reduce((n, s) => n + s.text.length, 0);
    let text = '';
    const cut: string[] = [];
    for (const s of allowed) {
        const room = limit - text.length;
        if (s.text.length <= room) text += s.text;
        else {
            if (room > 200) text += `${s.text.slice(0, room)}\n`;
            cut.push(s.file);
        }
    }
    const withheld = sections.filter(s => hidden(s.file)).map(s => s.file);
    return { text, files: sections.map(s => s.file), withheld, redacted: allowed.filter(s => s.redacted).map(s => s.file), cut, total, sent: Math.min(total, text.length), limit };
}

// ------------------------------------------------------------- stated intent

/** The pull request's title and description (GITHUB_EVENT_PATH), else the messages of the commits since `base`. */
export async function changeIntent(root: string, base: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<ChangeIntent> {
    const pr = pullRequestText(env);
    if (pr) return { source: 'pull request', title: pr.title, body: pr.body, issues: await linkedIssues(pr.body ?? '', env, fetchImpl) };
    const log = spawnSync('git', ['log', '--format=%B%n---', `${base}..HEAD`], { cwd: root, encoding: 'utf8' });
    const messages = log.status === 0 ? log.stdout.trim() : '';
    return messages ? { source: 'commits', title: `Commits since ${base}`, body: messages.slice(0, MAX_INTENT), issues: [] } : { source: 'none', issues: [] };
}

function pullRequestText(env: NodeJS.ProcessEnv): { title?: string; body?: string } | undefined {
    try {
        const event = JSON.parse(readFileSync(env['GITHUB_EVENT_PATH'] ?? '', 'utf8')) as { pull_request?: { title?: string; body?: string | null } };
        return event.pull_request ? { title: event.pull_request.title, body: event.pull_request.body ?? undefined } : undefined;
    } catch {
        return undefined;
    }
}

/** The issues a description closes ("Fixes #12", "Closes owner/repo#3" is skipped), read with GITHUB_TOKEN; none when it cannot. */
export async function linkedIssues(body: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<string[]> {
    const token = env['GITHUB_TOKEN'];
    const repository = env['GITHUB_REPOSITORY'];
    if (!token || !repository) return [];
    const numbers = [...new Set([...body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi)].map(m => m[1]))].slice(0, MAX_ISSUES);
    const issues: string[] = [];
    for (const n of numbers) {
        try {
            const res = await fetchImpl(`${env['GITHUB_API_URL'] ?? 'https://api.github.com'}/repos/${repository}/issues/${n}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } });
            if (!res.ok) continue;
            const issue = (await res.json()) as { title?: string; body?: string | null };
            issues.push(`#${n} ${issue.title ?? ''}\n${(issue.body ?? '').slice(0, MAX_ISSUE_TEXT)}`);
        } catch {
            // the summary goes on without it
        }
    }
    return issues;
}

// ------------------------------------------------------------------- the call

const SYSTEM = [
    'You summarise a code change for the people reviewing it. Answer with JSON only, no prose, exactly in the requested shape.',
    'Only state what the diff shows. Do not judge the quality of the code and do not report problems: the review\'s findings come from analysis, and you may only refer to the findings you are given, by their id.'
].join(' ');

/** What the prompt says of a changed file whose content was not all sent. */
function fileNote(diff: BoundedDiff, file: string): string {
    if (diff.withheld.includes(file)) return ' (content not sent)';
    const notes = [diff.redacted.includes(file) ? 'hunks with a secret not sent' : '', diff.cut.includes(file) ? 'cut at the limit' : ''].filter(Boolean);
    return notes.length ? ` (${notes.join('; ')})` : '';
}

/** The prompt: the stated intent, the findings' summaries, the file list and the (bounded) diff. */
export function summaryPrompt(diff: BoundedDiff, intent: ChangeIntent, findings: Finding[]): string {
    const listed = findings.slice(0, MAX_FINDINGS);
    const stated =
        intent.source === 'none'
            ? 'Stated intent: none (no description and no commit message).'
            : [`Stated intent (from the ${intent.source}):`, `Title: ${(intent.title ?? '').slice(0, 300)}`, (intent.body ?? '').slice(0, MAX_INTENT), ...intent.issues.map(i => `Linked issue ${i}`)].join('\n');
    return [
        stated,
        listed.length ? `Findings of the review (id, severity, rule, place, message):\n${listed.map((f, i) => `F${i + 1} ${f.severity} ${f.rule} ${f.loc ? formatLocation(f.loc) : ''}: ${f.message.slice(0, 200)}`).join('\n')}` : 'Findings of the review: none.',
        `Changed files (${diff.files.length}):\n${diff.files.map(f => `${f}${fileNote(diff, f)}`).join('\n')}`,
        `Diff (${diff.sent} of ${diff.total} characters${diff.sent < diff.total ? `: cut at the limit of ${diff.limit}, so say nothing about the files cut` : ''}):\n${diff.text}`,
        '1. Say what the change does, grouped by area (a module, a feature, tests, docs, build), in at most 5 areas of at most 4 short bullets each.',
        '2. Compare it with the stated intent: "matches", "partly" or "differs" ("no stated intent" when there is none); list the changes the intent does not mention, and the stated goals the diff does not touch.',
        '3. For findings that belong to one of the changes, give its id and the change.',
        'Answer: {"areas": [{"area": "...", "changes": ["..."]}], "intent": {"match": "matches" | "partly" | "differs" | "no stated intent", "unmentioned": ["..."], "untouched": ["..."]}, "related": [{"id": "F1", "change": "..."}]}'
    ].join('\n\n');
}

/** Asks the LLM for the summary of the change; throws when it cannot be had or its answer is not the requested shape. */
export async function summarizeChange(provider: LlmProvider, diff: BoundedDiff, intent: ChangeIntent, findings: Finding[]): Promise<ChangeSummary> {
    const answer = jsonIn(await provider.complete(SYSTEM, summaryPrompt(diff, intent, findings))) as RawSummary | undefined;
    if (!answer || !Array.isArray(answer.areas)) throw new Error(`${provider.name} did not answer in the requested shape`);
    const listed = findings.slice(0, MAX_FINDINGS);
    return {
        model: provider.name,
        areas: answer.areas.slice(0, MAX_ITEMS).map(a => ({ area: clean(a?.area), changes: texts(a?.changes) })).filter(a => a.area && a.changes.length),
        intent: intentOf(answer.intent, intent.source),
        related: (Array.isArray(answer.related) ? answer.related : []).flatMap(r => {
            const finding = /^F(\d+)$/.exec(String(r?.id ?? '').trim()) ? listed[Number(String(r.id).trim().slice(1)) - 1] : undefined;
            return finding && typeof r.change === 'string' ? [{ finding, change: clean(r.change) }] : [];
        }),
        diff: { files: diff.files, withheld: diff.withheld, redacted: diff.redacted, cut: diff.cut, total: diff.total, sent: diff.sent, limit: diff.limit }
    };
}

interface RawSummary {
    areas?: Array<{ area?: unknown; changes?: unknown }>;
    intent?: { match?: unknown; unmentioned?: unknown; untouched?: unknown };
    related?: Array<{ id?: unknown; change?: unknown }>;
}

const MATCHES = ['matches', 'partly', 'differs', 'no stated intent'] as const;

function intentOf(raw: RawSummary['intent'], source: ChangeIntent['source']): ChangeSummary['intent'] {
    const match = source === 'none' ? 'no stated intent' : (MATCHES.find(m => m === raw?.match) ?? 'unclear');
    return { match, source, unmentioned: texts(raw?.unmentioned), untouched: texts(raw?.untouched) };
}

function texts(xs: unknown): string[] {
    return Array.isArray(xs) ? xs.filter(x => typeof x === 'string').slice(0, MAX_ITEMS).map(clean).filter(Boolean) : [];
}

/** The LLM's text made safe for a comment: one line, no HTML (and so no hidden markers), no mentions. */
function clean(text: unknown): string {
    return String(text ?? '')
        .replace(/\s+/g, ' ')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/@(?=\w)/g, '@​')
        .trim()
        .slice(0, MAX_ITEM_TEXT);
}

// ------------------------------------------------------------- the markdown

/** The section of the review's summary comment: clearly labelled as the LLM's, not a finding. */
export function changeSummaryMarkdown(s: ChangeSummary): string {
    const verdict = { matches: 'the diff matches it', partly: 'the diff matches it in part', differs: 'the diff differs from it', 'no stated intent': 'there is no description to compare with', unclear: 'the LLM gave no clear answer' }[s.intent.match];
    const intentLines = [
        `**Stated intent** (${s.intent.source === 'none' ? 'none' : `the ${s.intent.source}`}): ${verdict}.`,
        ...(s.intent.unmentioned.length ? ['', 'Changes the description does not mention:', ...s.intent.unmentioned.map(x => `- ${x}`)] : []),
        ...(s.intent.untouched.length ? ['', 'Stated goals the diff does not touch:', ...s.intent.untouched.map(x => `- ${x}`)] : [])
    ];
    const related = s.related.map(r => `- \`${r.finding.rule}\`${r.finding.loc ? ` (${formatLocation(r.finding.loc)})` : ''}: ${r.change}`);
    const sent = s.diff.sent < s.diff.total ? `${s.diff.sent} of ${s.diff.total} characters of diff (limit ${s.diff.limit}; ${s.diff.cut.length} file(s) cut)` : `the whole diff (${s.diff.total} characters)`;
    return [
        '',
        '',
        `#### Summary (written by an LLM; not a finding)`,
        '',
        `<sub>By ${clean(s.model)}, from ${sent} of ${s.diff.files.length} changed file(s)${s.diff.withheld.length ? `, ${s.diff.withheld.length} withheld` : ''}${s.diff.redacted.length ? `, ${s.diff.redacted.length} without the hunks that hold a secret` : ''}, the description and the findings' summaries. It adds no finding and does not change the result of the check.</sub>`,
        '',
        ...s.areas.flatMap(a => [`**${a.area}**`, ...a.changes.map(c => `- ${c}`), '']),
        ...intentLines,
        ...(related.length ? ['', 'Findings and the change they belong to:', ...related] : [])
    ].join('\n');
}
