/** The report.md sections of the git history: ownership and knowledge at risk, change coupling. */
import type { CoupledPair, FileOwnership, QualityMetrics } from './quality/index.js';

const ROWS = 10;

/** A table cell: no line breaks, pipes escaped (author names come from git). */
function cell(text: string): string {
    return text.replace(/\s+/g, ' ').replace(/\|/g, '\\|');
}

function fileRow(f: FileOwnership): string {
    return `| \`${cell(f.file)}\` | ${cell(f.module)} | ${f.changes} | ${f.authors} | ${cell(f.mainAuthor)} (${f.mainShare}%) | ${f.inactiveShare}% |`;
}

const FILE_HEADER = ['| file | part | commits | authors | main author | by authors who left |', '| --- | --- | --- | --- | --- | --- |'];

/** Who changed each part, and the files whose knowledge is at risk. */
export function ownershipSection(m: Pick<QualityMetrics, 'ownership' | 'churn'>): string {
    const o = m.ownership;
    if (!o || !m.churn) return '';
    const out = ['## Ownership', '', `${o.authors} author(s) in the last ${m.churn.months} months, ${o.activeAuthors} of them with a commit in the last ${o.inactiveMonths}. Shares count commits; authors are told apart by email, after \`.mailmap\`.`, ''];
    if (o.modules.length) {
        out.push('| part | files changed | commits | authors | main author | by authors who left |', '| --- | --- | --- | --- | --- | --- |');
        for (const p of o.modules.slice(0, 2 * ROWS)) out.push(`| ${cell(p.module)} | ${p.files} | ${p.changes} | ${p.authors} | ${cell(p.mainAuthor)} (${p.mainShare}%) | ${p.inactiveShare}% |`);
        out.push('');
    }
    if (o.busFactorOne.length) out.push(`Hotspots only one author changed (bus factor 1): pair on them or review them with someone else, so more than one person knows them.`, '', ...FILE_HEADER, ...o.busFactorOne.map(fileRow), '');
    if (o.knowledgeLoss.length) {
        out.push(`Knowledge at risk: ${o.knowledgeLossFiles} file(s) mostly changed by authors with no commit in the last ${o.inactiveMonths} months. Whoever changes them next should get to know them first (read, test, document).`, '', ...FILE_HEADER, ...o.knowledgeLoss.map(fileRow), '');
    }
    return out.join('\n');
}

function pairRow(p: CoupledPair): string {
    const where = p.crossing ? (p.imported ? 'different parts, imported' : '**different parts, no import**') : 'same part';
    return `| \`${cell(p.files[0])}\` | \`${cell(p.files[1])}\` | ${p.shared} | ${p.confidence}% | ${where} |`;
}

/** The files that change together. */
export function couplingSection(m: Pick<QualityMetrics, 'coupling' | 'churn'>): string {
    const c = m.coupling;
    if (!c || !m.churn) return '';
    const out = [
        '## Change coupling',
        '',
        `Files changed together in at least ${c.minCommits} of ${c.commits} commits (merges and commits of more than ${c.maxFiles} files left out), in at least ${Math.round(c.minConfidence * 100)}% of their changes (shared commits over the mean of both files' commits). Pairs in different parts with no import between them are hidden dependencies (\`change-coupling\` findings).`,
        ''
    ];
    if (!c.pairs.length) return [...out, 'No coupled files.', ''].join('\n');
    const shown = [...c.pairs.filter(p => p.crossing && !p.imported), ...c.pairs.filter(p => !p.crossing || p.imported)].slice(0, 2 * ROWS);
    out.push('| file | changes with | shared commits | coupling | where |', '| --- | --- | --- | --- | --- |', ...shown.map(pairRow), '');
    if (c.pairs.length > shown.length) out.push(`${c.pairs.length - shown.length} more pair(s) in report.json.`, '');
    return out.join('\n');
}
