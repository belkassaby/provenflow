import { describe, expect, it } from 'vitest';
import { dashboardHtml, reportSummary, type HistoryEntry } from '../src/index.js';

const entry = (date: string, commit: string, warnings: number, git?: HistoryEntry['git']): HistoryEntry => ({
    date,
    commit,
    files: 10,
    codeLines: 1000 + warnings,
    findings: { error: 0, warning: warnings, info: 1 },
    categories: {},
    duplication: { percent: 1.5, clones: 2 },
    complexity: { mean: 2, p90: 7, overLimit: 3 },
    properties: { checked: 4, failed: 0 },
    ...(git ? { git } : {})
});

const report = {
    summary: { error: 0, warning: 8, info: 2 },
    quality: {
        metrics: {
            hotspots: [{ name: 'parse<T>', file: 'src/a&b.ts', line: 3, cognitive: 20, nesting: 3, changes: 4, score: 80 }],
            churn: { months: 12, commits: 30 },
            ownership: {
                inactiveMonths: 3,
                anonymous: false,
                authors: 2,
                activeAuthors: 1,
                modules: [],
                files: [],
                knowledgeLoss: [],
                knowledgeLossFiles: 0,
                busFactorOne: [{ file: 'src/a&b.ts', module: 'src', changes: 4, authors: 1, mainAuthor: '<img src=x onerror=alert(1)>', mainShare: 100, inactiveShare: 0 }]
            },
            coupling: { minCommits: 5, minConfidence: 0.5, maxFiles: 50, commits: 30, crossBoundary: 1, pairs: [{ files: ['core/x.ts', 'ui/y.ts'], modules: ['core', 'ui'], shared: 6, commits: [6, 7], confidence: 92, crossing: true, imported: false }] }
        }
    }
};

describe('pflow trends --html', () => {
    const projects = [
        { name: 'app <script>alert(1)</script>', entries: [entry('2026-01-01T00:00:00Z', 'aaa', 12), entry('2026-02-01T00:00:00Z', 'bbb', 9, { busFactorOneHotspots: 2, crossCoupling: 1 }), entry('2026-03-01T00:00:00Z', 'ccc', 5, { busFactorOneHotspots: 1, crossCoupling: 0 })], report: reportSummary(report), reportHref: 'app/report.md' },
        { name: 'lib & tools', entries: [entry('2026-02-15T00:00:00Z', 'ddd', 3)], reportHref: 'javascript:alert(1)' }
    ];
    const html = dashboardHtml(projects, { generated: '2026-03-02T10:00:00Z' });

    it('is one self-contained page: no script, no external resource, light and dark mode', () => {
        expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
        expect(html).not.toMatch(/<script/i);
        expect(html).not.toMatch(/(src|href)="(https?:)?\/\//);
        expect(html).toContain(`default-src 'none'`);
        expect(html).toContain('prefers-color-scheme:dark');
    });

    it('draws each measure over time, with every value', () => {
        expect(html).toContain('<polyline class="line"');
        expect(html).toContain('<title>2026-01-01 (aaa): 12</title>');
        expect(html).toContain('<title>2026-03-01 (ccc): 5</title>');
        expect(html).toContain('warnings</span> <span class="value">5</span> <span class="change">-7 since 2026-01-01</span>');
        expect(html).toContain('<title>2026-03-01 (ccc): 1</title>'); // hotspots with one author
        expect(html).toContain('<td>2026-02-01 (bbb)</td><td>9</td>'); // the table of values
    });

    it('puts the projects side by side and shows the latest analysis', () => {
        expect(html).toContain('<h2>Projects side by side</h2>');
        expect(html).toContain('<a href="#p1-lib-tools">lib &#38; tools</a>');
        expect(html).toContain('<a href="app/report.md">Full report</a>');
        expect(html).toContain('<code>src/a&#38;b.ts:3</code>');
        expect(html).toContain('<code>core/x.ts</code>');
        expect(html).toContain('1 across parts with no import between them');
        expect(dashboardHtml([projects[1]])).not.toContain('Projects side by side');
    });

    it('escapes every name and drops links that could run code', () => {
        expect(html).toContain('app &#60;script&#62;alert(1)&#60;/script&#62;');
        expect(html).not.toContain('<img');
        expect(html).toContain('&#60;img src=x onerror=alert(1)&#62; (100%)');
        expect(html).toContain('parse&#60;T&#62;');
        expect(html).not.toContain('javascript:');
        expect(reportSummary({ quality: {} })).toBeUndefined();
    });
});
