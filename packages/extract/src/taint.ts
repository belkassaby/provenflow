/**
 * ProvenFlow's own taint analysis, as findings: each flow of untrusted data to a sink that the front
 * ends found (typescript-taint.ts, python_taint.py) becomes a `taint-<kind>` finding at the sink, with
 * the steps from the source as its path. When Semgrep or CodeQL report the same kind of problem on the
 * same line, their finding is dropped: the first-party one carries the whole path.
 */
import type { ProvenflowConfig } from './config.js';
import type { Location, TaintFlowFact, TaintKind } from './ir.js';
import type { CounterexampleStep, Finding } from './models.js';

interface KindInfo {
    label: string;
    risk: string;
    fix: string;
    /** Rule ids of Semgrep and CodeQL about the same problem. */
    tools: RegExp;
}

const KINDS: Record<TaintKind, KindInfo> = {
    'command-injection': {
        label: 'command injection',
        risk: 'An attacker can run any command on the server.',
        fix: 'Do not build shell commands from input: pass the arguments as a list without a shell (execFile/spawn with an array, subprocess.run([...]) without shell=True), quote what must go through a shell (shlex.quote), and check the values against an allow-list.',
        tools: /command|shell|os-?system|subprocess|child-?process/i
    },
    'code-injection': {
        label: 'code injection',
        risk: 'The input runs as code in the process.',
        fix: 'Never evaluate input: parse it (JSON.parse, json.loads, ast.literal_eval) or map it to a fixed set of functions.',
        tools: /code-injection|eval|exec-use|function-constructor/i
    },
    'sql-injection': {
        label: 'SQL injection',
        risk: 'The input can change the query: read, change or delete any data.',
        fix: 'Use a parameterised query: a constant query with placeholders (?, $1, %s, :name) and the values passed separately (db.query(sql, [value]), cursor.execute(sql, (value,))).',
        tools: /sql/i
    },
    'path-traversal': {
        label: 'path traversal',
        risk: 'A path such as ../../etc/passwd reaches files outside the intended folder.',
        fix: 'Keep only the file name (path.basename, os.path.basename, secure_filename), or resolve the path and check that it stays inside the base folder.',
        tools: /path|travers|directory/i
    },
    xss: {
        label: 'cross-site scripting',
        risk: "Markup or script in the input runs in the user's browser.",
        fix: 'Escape the value for HTML (escape, html.escape, markupsafe.escape, a template engine that escapes) or send it as text (textContent, res.json, a template file with autoescaping).',
        tools: /xss|html|cross-site|markup|template/i
    },
    'open-redirect': {
        label: 'open redirect',
        risk: 'A link to the site can send users to any other site (phishing).',
        fix: 'Redirect only to relative paths of the site or to URLs whose host is on an allow-list.',
        tools: /redirect/i
    },
    deserialization: {
        label: 'unsafe deserialisation',
        risk: 'Deserialising untrusted data can run code.',
        fix: 'Do not deserialise untrusted data with pickle, node-serialize or yaml.load: use JSON or yaml.safe_load, or sign the data and check the signature first.',
        tools: /deserial|pickle|yaml|marshal|unserialize/i
    },
    ssrf: {
        label: 'server-side request forgery',
        risk: 'The server fetches a URL the caller chose: internal services and cloud metadata become reachable.',
        fix: 'Fetch only URLs whose host is on an allow-list, or build the URL from a fixed base and pass the input as an encoded path or query parameter (encodeURIComponent, urllib.parse.quote).',
        tools: /ssrf|request-forgery/i
    }
};

/** The taint analysis is on unless `"security": { "taint": false }`. */
export function taintEnabled(config: ProvenflowConfig): boolean {
    return config.security?.taint !== false;
}

/** Sources whoever runs the program controls: followed only with `"taint": { "localSources": true }`, as CodeQL's local threat model. */
const LOCAL_SOURCES = /^(process\.argv|sys\.argv|input\(\))$/;

export function taintFindings(flows: TaintFlowFact[], config: ProvenflowConfig = {}): Finding[] {
    const taint = config.security?.taint;
    const local = typeof taint === 'object' && taint.localSources === true;
    return flows.filter(f => local || !LOCAL_SOURCES.test(f.source)).map(taintFinding);
}

function taintFinding(flow: TaintFlowFact): Finding {
    const info = KINDS[flow.kind];
    const first = flow.steps[0]?.loc;
    const from = first && first.line !== flow.loc.line ? ` (line ${first.line})` : '';
    const counterexample: CounterexampleStep[] = flow.steps.map(s => ({ state: s.value, event: s.text, loc: s.loc }));
    return {
        rule: `taint-${flow.kind}`,
        category: 'security',
        severity: 'error',
        subject: flow.function,
        message: `Untrusted data from \`${flow.source}\`${from} reaches \`${flow.sink}\` without a sanitiser (${info.label}). ${info.risk}`,
        fix: info.fix,
        loc: flow.loc,
        related: distinct(flow.steps.map(s => s.loc).filter(l => l.line !== flow.loc.line || l.file !== flow.loc.file)),
        counterexample,
        source: 'analysis'
    };
}

function distinct(locs: Location[]): Location[] {
    const seen = new Set<string>();
    return locs.filter(l => !seen.has(`${l.file}:${l.line}`) && !!seen.add(`${l.file}:${l.line}`));
}

/**
 * The findings without the Semgrep and CodeQL findings of the same kind as a taint finding on the
 * same line. Run on the findings left after `ignore` and the selection: a taint finding that is
 * ignored or not selected does not hide another tool's finding.
 */
export function withoutTaintDuplicates(findings: Finding[]): Finding[] {
    const taint = findings.filter(f => f.rule.startsWith('taint-'));
    if (taint.length === 0) return findings;
    const atLine = new Map<string, TaintKind[]>();
    for (const f of taint) {
        if (!f.loc) continue;
        const key = `${f.loc.file}:${f.loc.line}`;
        atLine.set(key, [...(atLine.get(key) ?? []), f.rule.slice('taint-'.length) as TaintKind]);
    }
    return findings.filter(f => {
        if ((f.source !== 'semgrep' && f.source !== 'codeql') || !f.loc) return true;
        const kinds = atLine.get(`${f.loc.file}:${f.loc.line}`) ?? [];
        return !kinds.some(kind => KINDS[kind].tools.test(f.rule));
    });
}
