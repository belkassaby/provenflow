/** What the `pflow` commands share: the parsed options, the nuXmv checker, progress on the terminal. */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { Checker, Progress } from '@provenflow/extract';
import { configFromEnv, nuxmvInfo, runNuxmv, type Engine } from '../nuxmv-runner.js';

export const OPTIONS = {
    output: { type: 'string', short: 'o' },
    engine: { type: 'string', default: 'bdd' },
    bound: { type: 'string', default: '10' },
    help: { type: 'boolean', short: 'h' },
    verify: { type: 'boolean', default: false },
    reach: { type: 'string', multiple: true },
    within: { type: 'string' },
    steps: { type: 'string', multiple: true },
    visits: { type: 'string' },
    until: { type: 'string' },
    config: { type: 'string' },
    'fail-on': { type: 'string', default: 'error' },
    llm: { type: 'string' },
    'llm-fixes': { type: 'string', default: '0' },
    'llm-repair-attempts': { type: 'string' },
    'verify-mutation': { type: 'boolean', default: false },
    write: { type: 'boolean', default: false },
    report: { type: 'string', multiple: true },
    feedback: { type: 'string' },
    fix: { type: 'boolean', default: false },
    quiet: { type: 'boolean', short: 'q', default: false },
    base: { type: 'string' },
    files: { type: 'boolean', default: false },
    github: { type: 'boolean', default: false },
    'github-out': { type: 'string' },
    azure: { type: 'boolean', default: false },
    'check-run': { type: 'boolean', default: false },
    state: { type: 'string' },
    'no-analyzers': { type: 'boolean', default: false },
    analyzers: { type: 'boolean', default: false },
    'no-confirm': { type: 'boolean', default: false },
    coverage: { type: 'string', multiple: true },
    baseline: { type: 'string' },
    'no-baseline': { type: 'boolean', default: false },
    'new-only': { type: 'boolean', default: false },
    summary: { type: 'boolean' },
    mutate: { type: 'string' },
    test: { type: 'string' },
    max: { type: 'string' },
    before: { type: 'string' },
    update: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    instructions: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    checks: { type: 'string' },
    skip: { type: 'string' },
    scan: { type: 'string' },
    owner: { type: 'string' },
    depth: { type: 'string' },
    format: { type: 'string' },
    view: { type: 'string' },
    merge: { type: 'boolean', default: false },
    osv: { type: 'boolean', default: false },
    history: { type: 'string' },
    'no-history': { type: 'boolean', default: false },
    check: { type: 'boolean', default: false },
    branch: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    last: { type: 'string' },
    backfill: { type: 'string' },
    projects: { type: 'boolean', default: false },
    html: { type: 'string' },
    'report-url': { type: 'string' },
    'fix-pr': { type: 'boolean', default: false },
    port: { type: 'string' },
    host: { type: 'string' },
    'server-config': { type: 'string' },
    'insecure-no-auth': { type: 'boolean', default: false },
    'progress-json': { type: 'boolean', default: false },
    'until-stdin-closes': { type: 'boolean', default: false },
    labels: { type: 'string', multiple: true },
    'fail-on-labels': { type: 'boolean', default: false }
} as const;

export function parse(argv: string[]) {
    return parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
}

export type Values = ReturnType<typeof parse>['values'];

/** --checks a,b (the catalogue entries to check, instead of the default selection) and --skip c,d. */
export function checksOf(values: Values): { select?: string[]; skip?: string[] } | undefined {
    const list = (text: string | undefined) => text?.split(',').map(s => s.trim()).filter(Boolean);
    const select = list(values.checks);
    const skip = list(values.skip);
    return select || skip ? { select, skip } : undefined;
}

/** nuXmv when NUXMV_PATH (or PATH) has it; otherwise the explicit-state checker is used. */
export async function nuxmvChecker(values: Values): Promise<{ checker?: Checker; available: boolean }> {
    const nuxmv = configFromEnv();
    const available = (await nuxmvInfo(nuxmv)).available;
    return { available, checker: available ? (smv: string) => runNuxmv(smv, { engine: values.engine as Engine, bound: Number(values.bound) }, nuxmv) : undefined };
}

/** A progress line on the terminal (stderr), rewritten in place; nothing when stderr is not a terminal. */
export function terminalProgress(): ((p: Progress) => void) | undefined {
    if (!process.stderr.isTTY) return undefined;
    return p => {
        const line = `[${String(p.percent).padStart(3)}%] ${p.message}`;
        process.stderr.write(`\r\x1b[K${line.slice(0, (process.stderr.columns || 100) - 1)}`);
    };
}

/** What starts a progress line of --progress-json, which the IDEs read. */
export const PROGRESS_PREFIX = 'pflow-progress ';

/**
 * --progress-json: each step of the analysis as a line on stderr, `pflow-progress {"phase", "message",
 * "percent"}`, for a program to show (the VS Code extension and the JetBrains plugin).
 */
export function progressOutput(values: Values): ((p: Progress) => void) | undefined {
    if (values['progress-json']) return p => process.stderr.write(`${PROGRESS_PREFIX}${JSON.stringify(p)}\n`);
    return values.quiet ? undefined : terminalProgress();
}

export function clearProgress(): void {
    if (process.stderr.isTTY) process.stderr.write('\r\x1b[K');
}

/** The base of the pull request in a GitHub Actions run. */
export function githubBase(): string | undefined {
    try {
        const path = process.env['GITHUB_EVENT_PATH'];
        const event = path ? (JSON.parse(readFileSync(path, 'utf8')) as { pull_request?: { base?: { sha?: string } } }) : undefined;
        return event?.pull_request?.base?.sha;
    } catch {
        return undefined;
    }
}

export function failOnLevel(values: Values): 'error' | 'warning' | 'info' | 'none' {
    const v = values['fail-on'];
    if (v === 'error' || v === 'warning' || v === 'info' || v === 'none') return v;
    throw new Error(`--fail-on must be error, warning, info or none (not ${v}).`);
}
