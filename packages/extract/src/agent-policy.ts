/**
 * Deontic policies for agent-written code (`agents.deontic` in provenflow.config.json): what the
 * lines a coding agent wrote in a change must not do, or must come with, in the forms of the .pflow
 * policies:
 *
 *   { "forbidden": "unknown-state-write" }
 *   { "forbidden": "new-dependency", "unless": ["lockfile-changed", "osv-checked"] }
 *   { "obligated": "test-changed", "before": "unknown-state-write" }
 *
 * Events are found on agent-written lines only: a state variable set to a value the analysis cannot
 * know (`unknown-state-write`), a dependency added to a manifest (`new-dependency`), an import that
 * goes around a package's entry module (`facade-bypass`), an import of a module named at run time
 * (`dynamic-import`). Conditions hold for the whole change: a lockfile changed, the run asked osv.dev
 * and it reports nothing on the dependency, a test file changed. A violation is a finding with a
 * short counterexample (the agent's change, the event, each condition that does not hold), which
 * review comments, Azure threads and SARIF code flows show; at severity error it fails the check.
 */
import { basename } from 'node:path';
import type { AgentCondition, AgentDeonticPolicy, AgentEvent } from './config.js';
import type { Facts, Location } from './ir.js';
import type { CounterexampleStep, Finding } from './models.js';
import type { ChangedLines } from './review.js';
import { isTestFile } from './scan.js';

export const AGENT_EVENTS: AgentEvent[] = ['unknown-state-write', 'new-dependency', 'facade-bypass', 'dynamic-import'];
export const AGENT_CONDITIONS: AgentCondition[] = ['lockfile-changed', 'osv-checked', 'test-changed'];

/** What the policies are checked against: the change, who wrote which lines, and the run's results. */
export interface AgentChange {
    /** Lines written by coding agents. */
    agent: ChangedLines;
    /** Every changed line, and every changed file. */
    changed: ChangedLines;
    /** Commits by coding agents. */
    commits: string[];
    facts: Pick<Facts, 'writes' | 'modules'>;
    /** Every finding of the run (before the baseline). */
    findings: Finding[];
    /** Whether the run asked osv.dev about the dependencies. */
    osv: boolean;
    read: (file: string) => string | undefined;
    readBase: (file: string) => string | undefined;
}

interface Occurrence {
    event: AgentEvent | 'agent-change';
    subject: string;
    detail: string;
    loc: Location;
}

const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'pdm.lock', 'Cargo.lock', 'go.sum', 'composer.lock', 'Gemfile.lock']);
const MANIFEST = /^(package\.json|requirements[\w.-]*\.txt|pyproject\.toml|Cargo\.toml|go\.mod)$/;

const FIXES: Record<Occurrence['event'], string> = {
    'unknown-state-write': 'Write one of the variable\'s values (a literal or a checked conversion), so the state stays one the models know.',
    'new-dependency': 'Update the lockfile with the dependency and run the review with --osv (advisories.osv), or remove the dependency.',
    'facade-bypass': 'Import from the package\'s entry module; export the symbol there if it is missing.',
    'dynamic-import': 'Import the module by a literal name, or map the names to static imports.',
    'agent-change': 'Add what the policy obliges to the change.'
};

/** What is wrong with a policy: one of `forbidden` or `obligated`, `unless` with forbidden, `before` with obligated, known names. */
export function agentPolicyProblems(p: AgentDeonticPolicy): string[] {
    const problems: string[] = [];
    if (!p.forbidden === !p.obligated) problems.push('give one of "forbidden" (an event) or "obligated" (a condition)');
    if (p.unless && !p.forbidden) problems.push('"unless" goes with "forbidden"');
    if (p.before && !p.obligated) problems.push('"before" goes with "obligated"');
    for (const e of [p.forbidden, p.before]) if (e && !AGENT_EVENTS.includes(e)) problems.push(`unknown event "${e}" (${AGENT_EVENTS.join(', ')})`);
    for (const c of [p.obligated, ...conditionsOf(p.unless)]) if (c && !AGENT_CONDITIONS.includes(c)) problems.push(`unknown condition "${c}" (${AGENT_CONDITIONS.join(', ')})`);
    return problems;
}

function conditionsOf(unless: AgentDeonticPolicy['unless']): AgentCondition[] {
    return unless === undefined ? [] : Array.isArray(unless) ? unless : [unless];
}

/** The policy as .pflow writes it. */
export function agentPolicyText(p: AgentDeonticPolicy): string {
    if (p.forbidden) {
        const unless = conditionsOf(p.unless);
        return `FORBIDDEN ${p.forbidden}${unless.length ? ` UNLESS ${unless.join(' AND ')}` : ''}`;
    }
    return `OBLIGATED ${p.obligated}${p.before ? ` BEFORE ${p.before}` : ''}`;
}

/** The violations of the policies by the agent-written lines of a change; an ill-formed policy is an error. */
export function agentPolicyFindings(policies: AgentDeonticPolicy[], change: AgentChange): Finding[] {
    return policies.flatMap((p, i) => {
        const problems = agentPolicyProblems(p);
        if (problems.length) throw new Error(`agents.deontic[${i}] (${p.name ?? agentPolicyText(p)}): ${problems.join('; ')}.`);
        const event = p.forbidden ?? p.before;
        const conditions = p.forbidden ? conditionsOf(p.unless) : [p.obligated!];
        const occurrences = event ? EVENTS[event](change) : firstAgentLine(change);
        return occurrences.flatMap(o => {
            const unmet = conditions.map(c => unmetCondition(c, change, o)).filter((u): u is string => u !== undefined);
            return conditions.length === 0 || unmet.length ? [violation(p, p.name ?? `agent_policy_${i + 1}`, o, unmet, change)] : [];
        });
    });
}

function violation(p: AgentDeonticPolicy, name: string, o: Occurrence, unmet: string[], change: AgentChange): Finding {
    const text = agentPolicyText(p);
    const trace: CounterexampleStep[] = [
        { state: 'agent_change', event: `${change.commits.length} commit(s) by coding agents` },
        { state: o.event.replace(/-/g, '_'), event: o.detail, loc: o.loc },
        ...unmet.map(u => ({ state: 'condition_unmet', event: u })),
        { state: 'violated', event: text }
    ];
    return {
        rule: 'agent-policy-violated',
        category: 'practice',
        severity: p.severity ?? 'error',
        subject: `${name}: ${o.subject}`,
        message: `Agent-written code violates ${name} (${text}): ${o.detail}${unmet.length ? `, and ${unmet.join(', and ')}` : ''}.`,
        fix: p.reason ?? FIXES[o.event],
        loc: o.loc,
        source: 'analysis',
        counterexample: trace
    };
}

const EVENTS: Record<AgentEvent, (c: AgentChange) => Occurrence[]> = {
    'unknown-state-write': c =>
        c.facts.writes
            .filter(w => w.targets === null && onAgentLine(c, w.loc))
            .map(w => {
                const variable = w.variable.replace(/^.*#/, '');
                return { event: 'unknown-state-write', subject: variable, detail: `${w.event} sets ${variable} to a computed value (\`${w.text.trim()}\`), a state the models cannot know`, loc: w.loc };
            }),
    'dynamic-import': c =>
        c.facts.modules.flatMap(m =>
            (m.dynamicImports ?? []).filter(i => onAgentLine(c, i.loc)).map(i => ({ event: 'dynamic-import' as const, subject: m.file, detail: `${m.file} imports \`${i.specifier}\`, a module named at run time that the layer rules cannot see`, loc: i.loc }))
        ),
    'facade-bypass': c => c.findings.filter(f => f.rule === 'facade-bypassed' && f.loc && onAgentLine(c, f.loc)).map(f => ({ event: 'facade-bypass', subject: f.subject, detail: f.message.replace(/\.$/, ''), loc: f.loc! })),
    'new-dependency': newDependencies
};

function onAgentLine(c: AgentChange, loc: Location): boolean {
    return c.agent.get(loc.file)?.has(loc.line) === true;
}

function firstAgentLine(c: AgentChange): Occurrence[] {
    const [file, lines] = [...c.agent].sort(([a], [b]) => a.localeCompare(b))[0] ?? [];
    if (!file || !lines?.size) return [];
    return [{ event: 'agent-change', subject: file, detail: `coding agents wrote lines of ${c.agent.size} file(s), from ${file}`, loc: { file, line: Math.min(...lines) } }];
}

/** Why a condition does not hold for the change (undefined when it holds). */
function unmetCondition(condition: AgentCondition, c: AgentChange, o: Occurrence): string | undefined {
    const files = [...c.changed.keys()];
    switch (condition) {
        case 'lockfile-changed':
            return files.some(f => LOCKFILES.has(basename(f))) ? undefined : 'no lockfile changed';
        case 'test-changed':
            return files.some(isTestFile) ? undefined : 'no test changed';
        case 'osv-checked':
            if (!c.osv) return 'osv.dev was not asked (--osv, or advisories.osv)';
            return c.findings.some(f => f.source === 'osv' && f.subject.includes(o.subject)) ? `osv.dev reports ${o.subject}` : undefined;
    }
}

// ---------------------------------------------------------------------------- dependencies

/** Dependencies an agent-written line adds to a manifest (package.json, requirements, pyproject.toml, Cargo.toml, go.mod). */
function newDependencies(c: AgentChange): Occurrence[] {
    return [...c.changed.keys()]
        .filter(f => MANIFEST.test(basename(f)))
        .flatMap(file => {
            const before = dependencyLines(file, c.readBase(file) ?? '');
            return [...dependencyLines(file, c.read(file) ?? '')]
                .filter(([name, line]) => !before.has(name) && onAgentLine(c, { file, line }))
                .map(([name, line]) => ({ event: 'new-dependency' as const, subject: name, detail: `it adds the dependency ${name} to ${file}`, loc: { file, line } }));
        });
}

/** The dependencies a manifest declares, and the line of each. */
export function dependencyLines(file: string, text: string): Map<string, number> {
    const name = basename(file);
    const lines = text.split('\n');
    if (name === 'package.json') return packageJsonDependencies(lines);
    if (name === 'go.mod') return matching(lines, /^\s*(?:require\s+)?([\w.-]+\.[\w./-]+)\s+v\d/);
    if (name.endsWith('.txt')) return matching(lines, /^([A-Za-z0-9][\w.-]*)\s*(?:\[[^\]]*\])?\s*(?:[<>=!~;@]|$)/);
    return tomlDependencies(lines);
}

function matching(lines: string[], pattern: RegExp): Map<string, number> {
    const out = new Map<string, number>();
    lines.forEach((l, i) => {
        const m = pattern.exec(l);
        if (m && !out.has(m[1])) out.set(m[1], i + 1);
    });
    return out;
}

function packageJsonDependencies(lines: string[]): Map<string, number> {
    const out = new Map<string, number>();
    let inSection = false;
    lines.forEach((l, i) => {
        if (/^\s*"(dependencies|devDependencies|peerDependencies|optionalDependencies)"\s*:\s*\{\s*$/.test(l)) inSection = true;
        else if (inSection && /^\s*\}/.test(l)) inSection = false;
        else if (inSection) {
            const m = /^\s*"([^"]+)"\s*:/.exec(l);
            if (m) out.set(m[1], i + 1);
        }
    });
    return out;
}

/** pyproject.toml (PEP 621 arrays, Poetry tables) and Cargo.toml: keys of dependency tables, and strings of dependency arrays. */
function tomlDependencies(lines: string[]): Map<string, number> {
    const out = new Map<string, number>();
    let table = false;
    let array = false;
    lines.forEach((l, i) => {
        const header = /^\s*\[([^\]]+)\]\s*$/.exec(l);
        if (header) {
            table = /dependencies$/.test(header[1]);
            array = false;
            return;
        }
        if (/dependencies\s*=\s*\[/.test(l)) array = !/\]/.test(l.slice(l.indexOf('[') + 1));
        else if (array && /^\s*\]/.test(l)) array = false;
        const m = array ? /^\s*["']([A-Za-z0-9][\w.-]*)/.exec(l) : table ? /^\s*([A-Za-z0-9][\w.-]*)\s*=/.exec(l) : null;
        if (m && m[1] !== 'python' && !out.has(m[1])) out.set(m[1], i + 1);
    });
    return out;
}
