/**
 * `pflow trends --html`: the trends of one or more code bases as one self-contained static page, to
 * publish (GitHub Pages) or open offline. No script, font or request: the charts are inline SVG
 * (dashboard-charts.ts), the styles inline, a Content-Security-Policy forbids anything else, and the
 * page follows the system's light or dark mode. Everything inserted is escaped.
 */
import { escapeHtml as esc, lineChart, sparklineSvg, type Point } from './dashboard-charts.js';
import { MEASURES, type HistoryEntry, type Measure } from './history.js';
import type { CouplingMetrics, Hotspot, OwnershipMetrics } from './quality/index.js';

/** What the dashboard shows of a project's latest report.json. */
export interface ReportSummary {
    summary?: { error: number; warning: number; info: number };
    hotspots: Hotspot[];
    churn?: { months: number; commits: number };
    ownership?: OwnershipMetrics;
    coupling?: CouplingMetrics;
}

export interface DashboardProject {
    name: string;
    entries: HistoryEntry[];
    /** The project's latest report.json, read with `reportSummary`. */
    report?: ReportSummary;
    /** A link to the project's report: a relative path or an http(s) URL. */
    reportHref?: string;
}

export interface DashboardOptions {
    title?: string;
    /** The last runs shown (default 30). */
    last?: number;
    /** When the page was made, ISO 8601 (default now). */
    generated?: string;
}

const LISTED = 5;

/** The parts of a parsed report.json the dashboard shows, or nothing when it does not look like one. */
export function reportSummary(json: unknown): ReportSummary | undefined {
    const value = json as { summary?: ReportSummary['summary']; quality?: { metrics?: Partial<ReportSummary> } } | undefined;
    const metrics = value?.quality?.metrics;
    if (!metrics || !Array.isArray(metrics.hotspots)) return undefined;
    return { summary: value.summary, hotspots: metrics.hotspots, churn: metrics.churn, ownership: metrics.ownership, coupling: metrics.coupling };
}

/** A link target that cannot run code: relative, or http(s). */
function safeHref(href: string | undefined): string | undefined {
    if (!href) return undefined;
    return /^[a-z][a-z0-9+.-]*:/i.test(href) && !/^https?:/i.test(href) ? undefined : href;
}

function reportLink(p: DashboardProject, text: string): string {
    const href = safeHref(p.reportHref);
    return href ? `<a href="${esc(href)}">${esc(text)}</a>` : '';
}

/** The anchor of a project's section. */
function anchorOf(name: string, i: number): string {
    return `p${i}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
}

const withUnit = (value: number, m: Measure) => `${Math.round(value * 10) / 10}${m.unit ?? ''}`;

function seriesOf(entries: HistoryEntry[], m: Measure): Point[] {
    return entries.flatMap(e => {
        const value = m.value(e);
        return value === undefined ? [] : [{ date: e.date, value, label: `${e.date.slice(0, 10)}${e.commit ? ` (${e.commit})` : ''}: ${withUnit(value, m)}` }];
    });
}

function changeText(points: Point[], m: Measure): string {
    if (points.length < 2) return '';
    const d = Math.round((points[points.length - 1].value - points[0].value) * 10) / 10;
    return d === 0 ? 'no change' : `${d > 0 ? '+' : ''}${d}${m.unit ?? ''} since ${points[0].date.slice(0, 10)}`;
}

/** One measure of a project: its latest value and change, the chart, and the values as a table. */
function measureCard(entries: HistoryEntry[], m: Measure): string {
    const points = seriesOf(entries, m);
    if (!points.length) return '';
    const latest = points[points.length - 1];
    const rows = points.map(p => `<tr><td>${esc(p.label.split(': ')[0])}</td><td>${esc(withUnit(p.value, m))}</td></tr>`).join('');
    return `<figure class="card"><figcaption><span class="name">${esc(m.label)}</span> <span class="value">${esc(withUnit(latest.value, m))}</span> <span class="change">${esc(changeText(points, m))}</span></figcaption>${lineChart(points, m.label)}<details><summary>Values</summary><table><thead><tr><th>run</th><th>value</th></tr></thead><tbody>${rows}</tbody></table></details></figure>`;
}

/** The projects' latest measures side by side, each with its trend. */
function sideBySide(projects: DashboardProject[]): string {
    const measures = MEASURES.filter(m => projects.some(p => p.entries.some(e => m.value(e) !== undefined)));
    const head = `<tr><th>project</th><th>runs</th>${measures.map(m => `<th>${esc(m.label)}</th>`).join('')}</tr>`;
    const row = (p: DashboardProject, i: number) => {
        const cells = measures.map(m => {
            const values = seriesOf(p.entries, m).map(x => x.value);
            return values.length ? `<td><span class="value">${esc(withUnit(values[values.length - 1], m))}</span> ${sparklineSvg(values, `${p.name}: ${m.label}`)}</td>` : '<td class="none">-</td>';
        });
        return `<tr><th scope="row"><a href="#${anchorOf(p.name, i)}">${esc(p.name)}</a></th><td>${p.entries.length}</td>${cells.join('')}</tr>`;
    };
    return `<section><h2>Projects side by side</h2><div class="scroll"><table class="side"><thead>${head}</thead><tbody>${projects.map(row).join('')}</tbody></table></div></section>`;
}

function table(headers: string[], rows: string[][]): string {
    if (!rows.length) return '';
    return `<table><thead><tr>${headers.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

function hotspotsBlock(r: ReportSummary): string {
    const rows = r.hotspots.slice(0, LISTED).map(h => [esc(h.name), `<code>${esc(`${h.file}:${h.line}`)}</code>`, esc(h.cognitive), esc(h.changes ?? '-'), esc(h.score)]);
    const scope = r.churn ? `complexity times commits in the last ${r.churn.months} months` : 'the most complex functions (no git history)';
    return rows.length ? `<h4>Hotspots</h4><p class="note">${esc(scope)}</p>${table(['function', 'file', 'Cognitive Complexity', 'commits', 'score'], rows)}` : '';
}

function ownershipBlock(o: OwnershipMetrics | undefined): string {
    if (!o) return '';
    const file = (f: OwnershipMetrics['files'][number]) => [`<code>${esc(f.file)}</code>`, esc(`${f.mainAuthor} (${f.mainShare}%)`), esc(f.authors), esc(`${f.inactiveShare}%`)];
    const headers = ['file', 'main author', 'authors', 'by authors who left'];
    const single = o.busFactorOne.length ? `<p>Hotspots only one author changed:</p>${table(headers, o.busFactorOne.slice(0, LISTED).map(file))}` : '<p>No hotspot rests on a single author.</p>';
    const gone = o.knowledgeLoss.length ? `<p>${esc(o.knowledgeLossFiles)} file(s) mostly changed by authors with no commit in the last ${esc(o.inactiveMonths)} months:</p>${table(headers, o.knowledgeLoss.slice(0, LISTED).map(file))}` : '';
    return `<h4>Ownership</h4><p class="note">${esc(o.authors)} author(s), ${esc(o.activeAuthors)} active in the last ${esc(o.inactiveMonths)} months.</p>${single}${gone}`;
}

function couplingBlock(c: CouplingMetrics | undefined): string {
    if (!c) return '';
    const pairs = c.pairs.filter(p => p.crossing && !p.imported).slice(0, LISTED);
    const rows = pairs.map(p => [`<code>${esc(p.files[0])}</code>`, `<code>${esc(p.files[1])}</code>`, esc(p.shared), esc(`${p.confidence}%`)]);
    const text = `${c.pairs.length} coupled pair(s) of files, ${c.crossBoundary} across parts with no import between them.`;
    return `<h4>Change coupling</h4><p class="note">${esc(text)}</p>${table(['file', 'changes with', 'shared commits', 'coupling'], rows)}`;
}

/** The latest analysis of a project: findings, hotspots, ownership and coupling. */
function latestBlock(p: DashboardProject): string {
    const r = p.report;
    if (!r) return '';
    const s = r.summary;
    const findings = s ? `<p><strong>${esc(s.error)}</strong> errors, <strong>${esc(s.warning)}</strong> warnings, <strong>${esc(s.info)}</strong> notes.</p>` : '';
    return `<div class="latest"><h3>Latest analysis</h3>${findings}${hotspotsBlock(r)}${ownershipBlock(r.ownership)}${couplingBlock(r.coupling)}</div>`;
}

function projectSection(p: DashboardProject, i: number, last: number): string {
    const entries = p.entries.slice(-last);
    const [first, latest] = [entries[0], entries[entries.length - 1]];
    const period = latest ? `${entries.length} run(s), ${first.date.slice(0, 10)} to ${latest.date.slice(0, 10)}${latest.commit ? ` (latest ${latest.commit})` : ''}.` : 'No runs measured yet (pflow extract adds one).';
    const link = reportLink(p, 'Full report');
    const cards = MEASURES.map(m => measureCard(entries, m)).join('');
    return `<section id="${esc(anchorOf(p.name, i))}"><h2>${esc(p.name)}</h2><p class="note">${esc(period)}${link ? ` ${link}` : ''}</p>${cards ? `<div class="grid">${cards}</div>` : ''}${latestBlock(p)}</section>`;
}

const STYLE = `
:root{color-scheme:light;--surface:#ffffff;--card:#f6f6f4;--text:#191919;--muted:#666666;--grid:#dddddd;--series:#257de0;--link:#1a64b8}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--surface:#191919;--card:#232323;--text:#efefef;--muted:#9c9c9c;--grid:#3a3a3a;--series:#338ced;--link:#7fb5f2}}
*{box-sizing:border-box}body{margin:0;padding:24px;background:var(--surface);color:var(--text);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--link)}h1{font-size:22px;margin:0 0 4px}h2{font-size:18px;margin:32px 0 4px}h3{font-size:15px;margin:20px 0 4px}h4{font-size:14px;margin:16px 0 4px}
.note{color:var(--muted);margin:0 0 12px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px}
.card{margin:0;padding:10px 12px;background:var(--card);border-radius:8px}figcaption .name{color:var(--muted)}figcaption .value{font-weight:600;font-size:16px}figcaption .change{color:var(--muted);font-size:12px}
.chart{width:100%;height:auto;display:block;margin-top:6px}.spark{width:80px;height:20px;vertical-align:middle}
.gridline{stroke:var(--grid);stroke-width:1}.axis{fill:var(--muted);font-size:10px}
.line{fill:none;stroke:var(--series);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.dot{fill:var(--series);stroke:var(--card);stroke-width:2}.spark .dot{stroke:none}
table{border-collapse:collapse;margin:4px 0 8px}th,td{text-align:left;padding:4px 10px 4px 0;border-bottom:1px solid var(--grid);vertical-align:middle}th{font-weight:600;color:var(--muted)}
.side th[scope=row]{color:var(--text)}.side td{white-space:nowrap}.none{color:var(--muted)}.scroll{overflow-x:auto}code{font-size:12px}
details{margin-top:4px;font-size:12px}summary{cursor:pointer;color:var(--muted)}footer{margin-top:40px;color:var(--muted);font-size:12px}
`;

/** The dashboard of the projects' trends, as one HTML page. */
export function dashboardHtml(projects: DashboardProject[], options: DashboardOptions = {}): string {
    const title = options.title ?? 'Quality dashboard';
    const generated = options.generated ?? new Date().toISOString();
    const last = options.last ?? 30;
    const sections = projects.map((p, i) => projectSection(p, i, last)).join('\n');
    return [
        '<!DOCTYPE html>',
        '<html lang="en"><head><meta charset="utf-8">',
        `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`,
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        `<title>${esc(title)}</title><style>${STYLE}</style></head><body>`,
        `<header><h1>${esc(title)}</h1><p class="note">${esc(`${projects.length} code base(s), generated ${generated.slice(0, 16).replace('T', ' ')} UTC by ProvenFlow.`)}</p></header>`,
        projects.length > 1 ? sideBySide(projects) : '',
        sections,
        '<footer>Each point is a run of pflow extract; hover a point for its date, commit and value. Measures over time come from the history (.provenflow/history.jsonl); the latest analysis from report.json.</footer>',
        '</body></html>',
        ''
    ].join('\n');
}
