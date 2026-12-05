/**
 * The inline SVG charts of the dashboard (dashboard.ts), drawn here: no library, no script. Each chart
 * is one series, so the page title names it and no legend is needed; every point carries a <title>,
 * which browsers show on hover. Colours are CSS variables, so the dark mode is the page's own.
 */

/** Text for HTML: &, <, >, " and ' escaped (attributes are always double-quoted). */
export function escapeHtml(text: string | number | undefined): string {
    return String(text ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

export interface Point {
    date: string;
    value: number;
    /** Shown on hover, e.g. the date, commit and value. */
    label: string;
}

const W = 320;
const H = 140;
const PAD = { left: 40, right: 10, top: 10, bottom: 22 };

/** Rounded to at most one decimal, for labels. */
function short(value: number): string {
    return String(Math.round(value * 10) / 10);
}

/** The value range drawn: from 0 (or below, for negative values) to the highest value. */
function range(values: number[]): [number, number] {
    const lo = Math.min(0, ...values);
    const hi = Math.max(...values);
    return [lo, hi === lo ? lo + 1 : hi];
}

/** The x position of each point: by date, or evenly spaced when the dates are all the same. */
function xPositions(points: Point[], left: number, width: number): number[] {
    const times = points.map(p => Date.parse(p.date)).map((t, i) => (Number.isNaN(t) ? i : t));
    const [first, last] = [Math.min(...times), Math.max(...times)];
    if (points.length === 1) return [left + width / 2];
    return last === first ? points.map((_, i) => left + (i / (points.length - 1)) * width) : times.map(t => left + ((t - first) / (last - first)) * width);
}

function scaled(points: Point[], box: { left: number; top: number; width: number; height: number }): Array<[number, number]> {
    const [lo, hi] = range(points.map(p => p.value));
    const xs = xPositions(points, box.left, box.width);
    return points.map((p, i) => [xs[i], box.top + box.height - ((p.value - lo) / (hi - lo)) * box.height]);
}

const coords = (xy: Array<[number, number]>) => xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

/** A line chart of one measure over time, with its range on the y axis and the first and last dates. */
export function lineChart(points: Point[], title: string): string {
    if (!points.length) return '';
    const box = { left: PAD.left, top: PAD.top, width: W - PAD.left - PAD.right, height: H - PAD.top - PAD.bottom };
    const [lo, hi] = range(points.map(p => p.value));
    const xy = scaled(points, { ...box, left: box.left + 6, width: box.width - 12 });
    const bottom = box.top + box.height;
    const grid = [box.top, box.top + box.height / 2, bottom].map(y => `<line class="gridline" x1="${box.left}" x2="${W - PAD.right}" y1="${y}" y2="${y}"/>`).join('');
    const yLabels = `<text class="axis" x="${box.left - 6}" y="${box.top + 4}" text-anchor="end">${escapeHtml(short(hi))}</text><text class="axis" x="${box.left - 6}" y="${bottom + 4}" text-anchor="end">${escapeHtml(short(lo))}</text>`;
    const [first, last] = [points[0], points[points.length - 1]];
    const xLabels = `<text class="axis" x="${box.left}" y="${H - 6}">${escapeHtml(first.date.slice(0, 10))}</text>${points.length > 1 ? `<text class="axis" x="${W - PAD.right}" y="${H - 6}" text-anchor="end">${escapeHtml(last.date.slice(0, 10))}</text>` : ''}`;
    const line = points.length > 1 ? `<polyline class="line" points="${coords(xy)}"/>` : '';
    const dots = xy.map(([x, y], i) => `<circle class="dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4"><title>${escapeHtml(points[i].label)}</title></circle>`).join('');
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(title)}">${grid}${yLabels}${xLabels}${line}${dots}</svg>`;
}

/** A small line of the values, for the table of projects side by side. */
export function sparklineSvg(values: number[], title: string): string {
    if (values.length < 2) return '';
    const points = values.map(value => ({ date: '', value, label: '' })); // no dates: evenly spaced
    const xy = scaled(points, { left: 2, top: 2, width: 76, height: 16 });
    const [x, y] = xy[xy.length - 1];
    return `<svg class="spark" viewBox="0 0 80 20" role="img" aria-label="${escapeHtml(title)}"><title>${escapeHtml(title)}</title><polyline class="line" points="${coords(xy)}"/><circle class="dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.5"/></svg>`;
}
