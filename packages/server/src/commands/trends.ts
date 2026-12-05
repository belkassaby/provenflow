/** `pflow trends`: how a code base's quality moved over its runs, or the trends of several (the projects of one owner). */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { appendHistory, baseOverrides, commitsToBackfill, dashboardHtml, extractProject, historyEntry, historyPath, loadConfig, mapProjects, readHistory, reportSummary, trendsMarkdown, type DashboardProject, type HistoryEntry } from '@provenflow/extract';
import type { Values } from './shared.js';

const DEFAULT_LAST = 30;

interface Project {
    name: string;
    root: string;
    entries: HistoryEntry[];
}

export async function trendsCommand(values: Values, dirs: string[]): Promise<number> {
    const roots = withOwnersProjects(dirs.length ? dirs.map(d => resolve(d)) : [resolve('.')], values);
    const projects: Project[] = [];
    for (const root of roots) {
        const file = historyPath(root, loadConfig(root, values.config), roots.length === 1 ? values.history : undefined);
        if (!file) continue;
        if (values.backfill) await backfill(root, file, Number(values.backfill), values);
        projects.push({ name: basename(root), root, entries: readHistory(file) });
    }
    const last = values.last ? Number(values.last) : DEFAULT_LAST;
    if (values.html) return writeDashboard(values.html, projects, last, values);
    const listed = projects.map(({ name, entries }) => ({ name, entries }));
    const text = values.json ? `${JSON.stringify(listed, null, 2)}\n` : trendsMarkdown(listed, last);
    if (values.output) writeFileSync(values.output, text);
    else process.stdout.write(text);
    return 0;
}

/** --html: the dashboard, with each project's latest report (the default output folder of pflow extract) when there is one. */
function writeDashboard(file: string, projects: Project[], last: number, values: Values): number {
    const out = resolve(file);
    const shown: DashboardProject[] = projects.map(p => ({ name: p.name, entries: p.entries, ...latestReport(p, dirname(out), values['report-url']) }));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, dashboardHtml(shown, { last }));
    if (!values.quiet) console.error(`Wrote ${file}: ${projects.length} code base(s).`);
    return 0;
}

/**
 * A project's report.json (its summary) and the link to its report: --report-url, with {project}
 * replaced by the project's name, else the path of its report.md from the dashboard's folder.
 */
function latestReport(p: Project, from: string, url: string | undefined): Pick<DashboardProject, 'report' | 'reportHref'> {
    const dir = join(p.root, '.provenflow', 'extract');
    const json = join(dir, 'report.json');
    const report = existsSync(json) ? readSummary(json) : undefined;
    const markdown = join(dir, 'report.md');
    const local = existsSync(markdown) ? relative(from, markdown).split('\\').join('/') : undefined;
    return { report, reportHref: url ? url.split('{project}').join(encodeURIComponent(p.name)) : local };
}

function readSummary(file: string): DashboardProject['report'] {
    try {
        return reportSummary(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
        return undefined; // an unreadable report: the dashboard shows the trends only
    }
}

/** --projects: the projects around the first code base with the same owner (as pflow c4 maps them), besides those given. */
function withOwnersProjects(roots: string[], values: Values): string[] {
    if (!values.projects) return roots;
    const map = mapProjects(roots[0], { sources: false });
    return [...new Set([...roots, ...map.projects.filter(p => p.owned).map(p => p.dir)])];
}

/** Measures up to `count` older commits of the code base (spread over the last year) that the history does not have yet. */
async function backfill(root: string, file: string, count: number, values: Values): Promise<void> {
    const known = new Set(readHistory(file).map(e => e.commit));
    const commits = commitsToBackfill(root, count).filter(c => !known.has(c.commit));
    for (const [i, c] of commits.entries()) {
        if (!values.quiet) console.error(`Measuring ${basename(root)} at ${c.commit} (${c.date.slice(0, 10)}), ${i + 1} of ${commits.length}…`);
        const result = await extractProject(root, { configFile: values.config, overrides: baseOverrides(root, c.commit), analyzers: false, confirm: false, quickFixes: 0 });
        appendHistory(file, historyEntry(result, c.date, c.commit));
    }
}
