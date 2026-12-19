/**
 * Optional LLM assistance, never trusted on its own word:
 *
 *  - computed writes (`status.set(next)`): the LLM says which values they
 *    can write; an answer is kept only if it cites a write the parser found
 *    and uses values of the variable's type;
 *  - properties: the LLM suggests requirements (from names, comments and
 *    transitions); a suggestion is kept only if it parses, and nuXmv decides
 *    whether the code satisfies it;
 *  - fixes: the LLM proposes edits for a finding; a fix is marked verified
 *    only if re-running the whole analysis on the edited files removes the
 *    finding without adding new ones.
 *
 * Answers are cached by the hash of the prompt, so a run is reproducible and
 * a second run costs nothing.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDiagram, serializeDiagram } from '@provenflow/language';
import { formatLocation, type Facts, type StateWriteFact } from './ir.js';
import type { ExtractedModel, Finding } from './models.js';
import { verifyProposals, type Baseline, type BuildCheck, type Edit, type Proposal, type Rerun, type RerunResult } from './fixes.js';
import { exemplarPrompt, exemplarsFor, readExemplars, type Exemplar } from './review-calibration.js';
import { DEFAULT_REPAIR_ATTEMPTS, patchFeedback, recordingRerun, repairLoop, repairPrompt, type RepairFeedback } from './repair.js';

export type { Edit, Rerun } from './fixes.js';

export { logged, metered, providerFromSpec } from './llm-providers.js';
export type { LlmEvent, LlmProvider, LlmUsage } from './llm-types.js';
import type { LlmEvent, LlmProvider } from './llm-types.js';

/** Caches answers on disk by the hash of provider, system prompt and user prompt. */
export function cachedProvider(provider: LlmProvider, dir: string): LlmProvider {
    return {
        name: provider.name,
        async complete(system, user, onEvent?: (e: LlmEvent) => void) {
            const key = createHash('sha256').update(`${provider.name}\n${system}\n${user}`).digest('hex');
            const file = join(dir, `${key}.json`);
            if (existsSync(file)) {
                onEvent?.({ type: 'note', text: 'cached answer (asked before with the same code): no tokens used' });
                return (JSON.parse(readFileSync(file, 'utf8')) as { answer: string }).answer;
            }
            const answer = await provider.complete(system, user, onEvent);
            mkdirSync(dir, { recursive: true });
            writeFileSync(file, JSON.stringify({ provider: provider.name, answer }, null, 2));
            return answer;
        }
    };
}

const SYSTEM = 'You analyse source code for a model checker. Answer with JSON only, no prose, exactly in the requested shape. Only state what the code shows; cite file and line for every claim.';

/** The JSON of an LLM's answer (fenced or not); undefined when there is none. */
export function jsonIn(answer: string): unknown {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(answer);
    const text = fenced ? fenced[1] : answer.slice(answer.search(/[[{]/));
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

function excerpt(root: string, file: string, line: number, radius: number): string {
    try {
        const lines = readFileSync(join(root, file), 'utf8').split('\n');
        const from = Math.max(0, line - 1 - radius);
        return lines
            .slice(from, line + radius)
            .map((l, i) => `${String(from + i + 1).padStart(5)}  ${l}`)
            .join('\n');
    } catch {
        return '';
    }
}

// ------------------------------------------------------------ computed writes

export interface LlmLog {
    accepted: string[];
    rejected: string[];
}

/** The writes of `facts`, with the computed ones the LLM resolved (and the parser confirmed) filled in. */
export async function resolveDynamicWrites(facts: Facts, provider: LlmProvider): Promise<{ writes: StateWriteFact[]; log: LlmLog }> {
    const log: LlmLog = { accepted: [], rejected: [] };
    const resolved = new Map<StateWriteFact, StateWriteFact>();
    const byVariable = new Map<string, StateWriteFact[]>();
    for (const w of facts.writes.filter(w => w.targets === null || w.incomplete)) byVariable.set(w.variable, [...(byVariable.get(w.variable) ?? []), w]);
    for (const [variable, writes] of byVariable) {
        const v = facts.stateVariables.find(x => x.id === variable);
        if (!v) continue;
        const user = [
            `State variable ${v.name} (${formatLocation(v.loc)}) takes the values: ${v.values.join(', ')}.`,
            'These writes assign it a computed value. For each, list the values it can actually write and, if the code restricts it, the values the variable has just before.',
            'Answer: {"writes": [{"file": "...", "line": 0, "targets": ["..."], "sources": ["..."] or null, "reason": "..."}]}',
            ...writes.map(w => `\n--- ${formatLocation(w.loc)} in ${w.event}\n${excerpt(facts.root, w.loc.file, w.loc.line, 25)}`)
        ].join('\n');
        const answer = jsonIn(await provider.complete(SYSTEM, user)) as { writes?: Array<{ file: string; line: number; targets: string[]; sources: string[] | null; reason?: string }> } | undefined;
        for (const proposal of answer?.writes ?? []) {
            const write = writes.find(w => w.loc.file === proposal.file && w.loc.line === proposal.line);
            const valid = (xs: unknown) => Array.isArray(xs) && xs.length > 0 && xs.every(x => typeof x === 'string' && v.values.includes(x));
            if (!write) {
                log.rejected.push(`${v.name}: ${proposal.file}:${proposal.line} is not a write the parser found`);
                continue;
            }
            if (!valid(proposal.targets) || (proposal.sources !== null && proposal.sources !== undefined && !valid(proposal.sources))) {
                log.rejected.push(`${v.name} at ${formatLocation(write.loc)}: values outside ${v.values.join('|')}`);
                continue;
            }
            resolved.set(write, { ...write, targets: [...new Set([...(write.targets ?? []), ...proposal.targets])], sources: proposal.sources ?? write.sources, incomplete: undefined, event: `${write.event} [llm]` });
            log.accepted.push(`${v.name} at ${formatLocation(write.loc)} writes ${proposal.targets.join('/')}${proposal.reason ? `: ${proposal.reason}` : ''}`);
        }
    }
    return { writes: facts.writes.map(w => resolved.get(w) ?? w), log };
}

// ----------------------------------------------------------------- properties

/** The models, with the requirements the LLM suggested (and that parse) added as properties for nuXmv to check. */
export async function suggestProperties(models: ExtractedModel[], root: string, provider: LlmProvider, limit = 10): Promise<{ models: ExtractedModel[]; log: LlmLog }> {
    const log: LlmLog = { accepted: [], rejected: [] };
    const extended = new Map<ExtractedModel, ExtractedModel>();
    for (const original of models.filter(x => x.kind === 'state-machine').slice(0, limit)) {
        const m: ExtractedModel = { ...original, model: { ...original.model, specs: [...original.model.specs] }, origins: { ...original.origins } };
        extended.set(original, m);
        const transitions = m.model.transitions.map(t => `${m.values[t.source] ?? t.source} -> ${m.values[t.target] ?? t.target}: ${(m.evidence[`${t.source}->${t.target}`] ?? []).map(e => `${e.event}${e.loc ? ` (${formatLocation(e.loc)})` : ''}`).join('; ')}`);
        const user = [
            `State machine of ${m.subject}${m.loc ? ` (declared at ${formatLocation(m.loc)})` : ''}. States (nuXmv ids): ${m.model.states.map(s => s.name).join(', ')}.`,
            `Transitions found in the code:\n${transitions.join('\n')}`,
            m.loc ? `Declaration:\n${excerpt(root, m.loc.file, m.loc.line, 12)}` : '',
            'Suggest up to 3 requirements the code is meant to satisfy (ordering, "never X after Y", "Z eventually follows W"), as nuXmv LTL or CTL over `state = <id>` only.',
            'Answer: {"properties": [{"name": "snake_case", "kind": "LTLSPEC" | "CTLSPEC", "expression": "...", "rationale": "..."}]}'
        ].join('\n\n');
        const answer = jsonIn(await provider.complete(SYSTEM, user)) as { properties?: Array<{ name: string; kind: string; expression: string; rationale?: string }> } | undefined;
        for (const p of answer?.properties ?? []) {
            if (!['LTLSPEC', 'CTLSPEC'].includes(p.kind) || typeof p.expression !== 'string') continue;
            const name = `llm_${String(p.name).replace(/\W/g, '_')}`.slice(0, 40);
            const candidate = { ...m.model, specs: [...m.model.specs, { kind: p.kind as 'LTLSPEC' | 'CTLSPEC', name, expression: p.expression }] };
            const parsed = await parseDiagram(serializeDiagram(candidate));
            if (parsed.diagnostics.some(d => d.severity === 'error')) {
                log.rejected.push(`${m.subject}: property '${p.expression}' does not parse`);
                continue;
            }
            m.model.specs.push({ kind: p.kind as 'LTLSPEC' | 'CTLSPEC', name, expression: p.expression });
            m.origins[name] = {
                rule: 'suggested-property-violated',
                category: m.kind === 'state-machine' ? 'state-machine' : 'lifecycle',
                severity: 'warning',
                message: `${m.subject} violates a requirement suggested by ${provider.name}: ${p.rationale ?? p.expression}`,
                fix: 'Check whether the requirement is intended. If it is, change the transition the counterexample points to; if not, ignore it.',
                loc: m.loc
            };
            log.accepted.push(`${m.subject}: ${p.kind} ${p.expression}`);
        }
    }
    return { models: models.map(m => extended.get(m) ?? m), log };
}

// ----------------------------------------------------------------------- fixes

/**
 * One finding, fixed by the LLM from its suggested fix: the whole file when it is not too long
 * (otherwise the code around the finding), the counterexample and the related places. The answer
 * is exact search/replace edits, which the caller turns into a diff and verifies.
 */
export async function proposeFixFor(f: Finding, root: string, provider: LlmProvider, onEvent?: (e: LlmEvent) => void, context: FixPromptContext = {}): Promise<Proposal | undefined> {
    if (!f.loc) return undefined;
    const whole = readFileText(root, f.loc.file);
    const numbered = (text: string) => text.split('\n').map((l, i) => `${String(i + 1).padStart(5)}| ${l}`).join('\n');
    const others = [...new Set((f.related ?? []).map(r => r.file).filter(file => file !== f.loc!.file))].slice(0, 2);
    const user = [
        `Finding (${f.rule}, ${f.severity}) about ${f.subject}, at ${f.loc.file}:${f.loc.line}:`,
        f.message,
        `Suggested fix: ${f.fix}`,
        ...(f.counterexample && f.counterexample.length > 1 ? [`How it goes wrong (counterexample, as calls in the code):\n${f.counterexample.map((c, i) => `${i}. ${c.event ? `${c.event} -> ` : ''}${c.state}${c.loc ? ` (${c.loc.file}:${c.loc.line})` : ''}`).join('\n')}`] : []),
        whole !== undefined && whole.split('\n').length <= 600 ? `--- ${f.loc.file} (whole file, with line numbers for reference)\n${numbered(whole)}` : `--- ${f.loc.file} around line ${f.loc.line}\n${excerpt(root, f.loc.file, f.loc.line, 60)}`,
        ...others.map(file => `--- ${file} (related)\n${excerpt(root, file, (f.related ?? []).find(r => r.file === file)!.line, 25)}`),
        ...exemplarPrompt(exemplarsFor(context.exemplars ?? readExemplars(root), f)),
        ...repairPrompt(context.history ?? []),
        'Implement the suggested fix with the smallest change that makes the finding go away without introducing another problem, and that still compiles. Keep the style of the code.',
        'Answer with exact search/replace edits: each search is copied verbatim from the file (without the line numbers), is long enough to occur exactly once, and replace is its new text.',
        'Answer: {"edits": [{"file": "...", "search": "...", "replace": "..."}], "explanation": "one or two sentences"}'
    ].join('\n\n');
    const answer = jsonIn(await provider.complete(SYSTEM, user, onEvent)) as { edits?: Edit[]; explanation?: string } | undefined;
    const edits = (answer?.edits ?? []).filter(e => typeof e?.file === 'string' && typeof e.search === 'string' && typeof e.replace === 'string');
    return edits.length > 0 ? { finding: f, edits, explanation: answer?.explanation ?? '', by: provider.name } : undefined;
}

/** What else the fix prompt carries: the feedback of rejected attempts, and earlier verified fixes of the rule (default: those of `pflow calibrate-review`). */
export interface FixPromptContext {
    history?: RepairFeedback[];
    exemplars?: Exemplar[];
}

function readFileText(root: string, file: string): string | undefined {
    try {
        return readFileSync(join(root, file), 'utf8');
    } catch {
        return undefined;
    }
}

/** Proposals from the LLM for the first `limit` warnings/errors without a patch yet (verified by the caller). */
export async function proposeFixes(findings: Finding[], root: string, provider: LlmProvider, limit = 5): Promise<Proposal[]> {
    const proposals: Proposal[] = [];
    const exemplars = readExemplars(root);
    for (const f of findings.filter(x => x.loc && x.severity !== 'info' && !x.suggestedPatch).slice(0, limit)) {
        const locs = [f.loc!, ...(f.related ?? [])].filter((l, i, all) => all.findIndex(x => x.file === l.file && Math.abs(x.line - l.line) < 20) === i).slice(0, 3);
        const user = [
            `Finding (${f.rule}): ${f.message}`,
            `Suggested direction: ${f.fix}`,
            ...locs.map(l => `--- ${l.file} around line ${l.line}\n${excerpt(root, l.file, l.line, 30)}`),
            ...exemplarPrompt(exemplarsFor(exemplars, f)),
            'Propose the smallest change that fixes it, as exact search/replace edits (search must be copied verbatim from the file, without line numbers, and occur once).',
            'Answer: {"edits": [{"file": "...", "search": "...", "replace": "..."}], "explanation": "..."}'
        ].join('\n\n');
        const answer = jsonIn(await provider.complete(SYSTEM, user)) as { edits?: Edit[]; explanation?: string } | undefined;
        const edits = (answer?.edits ?? []).filter(e => typeof e?.file === 'string' && typeof e.search === 'string' && typeof e.replace === 'string');
        if (edits.length > 0) proposals.push({ finding: f, edits, explanation: answer?.explanation ?? '', by: provider.name });
    }
    return proposals;
}

/** The findings, with a patch proposed by the LLM on the first `limit` warnings/errors, verified by re-running the checks. */
export async function suggestFixes(
    findings: Finding[],
    root: string,
    provider: LlmProvider,
    rerun: Rerun,
    limit = 5,
    baseline?: Baseline,
    buildCheck?: BuildCheck,
    onProposal?: (proposal: Proposal, index: number, total: number) => Promise<void>
): Promise<{ findings: Finding[]; log: LlmLog }> {
    return suggestAndRepairFixes(findings, root, provider, rerun, { limit, attempts: 1, baseline, buildCheck, onProposal });
}

export interface RepairOptions {
    limit?: number;
    /** Patches tried per finding, the first included (default 3). */
    attempts?: number;
    baseline?: Baseline;
    buildCheck?: BuildCheck;
    onProposal?: (proposal: Proposal, index: number, total: number) => Promise<void>;
}

/**
 * LLM patches for the first `limit` warnings/errors, each verified by re-running the checks; a
 * rejected one is repaired against its RepairFeedback (counterexample, new findings, failing build)
 * until one is verified or `attempts` patches were tried.
 */
export async function suggestAndRepairFixes(findings: Finding[], root: string, provider: LlmProvider, rerun: Rerun, options: RepairOptions = {}): Promise<{ findings: Finding[]; log: LlmLog }> {
    const reruns = new Map<Finding, RerunResult>();
    let current: Finding | undefined;
    const recorded: Rerun = async overrides => {
        const result = await rerun(overrides);
        if (current) reruns.set(current, result);
        return result;
    };
    const onProposal = async (p: Proposal, i: number, n: number) => {
        current = p.finding;
        await options.onProposal?.(p, i, n);
    };
    const first = await verifyProposals(findings, await proposeFixes(findings, root, provider, options.limit ?? 5), root, recorded, undefined, options.baseline, options.buildCheck, onProposal);
    const log: LlmLog = { accepted: first.accepted, rejected: first.rejected };
    const attempts = options.attempts ?? DEFAULT_REPAIR_ATTEMPTS;
    const repaired = new Map<Finding, Finding>();
    for (const [i, f] of first.findings.entries()) {
        const original = findings[i];
        const feedback = f.suggestedPatch?.by === provider.name ? patchFeedback(1, original, f, reruns.get(original), findings) : undefined;
        if (!feedback) continue;
        if (attempts <= 1) repaired.set(f, { ...f, suggestedPatch: { ...f.suggestedPatch!, repair: { attempts: 1, feedback: [feedback] } } });
        else repaired.set(f, await repairFinding(original, [feedback], { root, provider, rerun, before: findings, attempts: attempts - 1, options, log }));
    }
    return { findings: first.findings.map(f => repaired.get(f) ?? f), log };
}

/** Further attempts at one finding, starting from the feedback on the first patch. */
async function repairFinding(
    original: Finding,
    earlier: RepairFeedback[],
    run: { root: string; provider: LlmProvider; rerun: Rerun; before: Finding[]; attempts: number; options: RepairOptions; log: LlmLog }
): Promise<Finding> {
    const recorder = recordingRerun(run.rerun);
    const propose = async (history: RepairFeedback[]) => proposeFixFor({ ...original, suggestedPatch: undefined }, run.root, run.provider, undefined, { history: [...earlier, ...history.map(h => ({ ...h, attempt: h.attempt + earlier.length }))] });
    const check = async (p: Proposal) => {
        const verified = await verifyProposals(run.before, [{ ...p, finding: original }], run.root, recorder.rerun, undefined, run.options.baseline, run.options.buildCheck);
        return { finding: verified.findings[run.before.indexOf(original)] ?? original, rerun: recorder.take() };
    };
    const result = await repairLoop(original, run.attempts, propose, check, run.before);
    const ok = result.finding.suggestedPatch?.verified === true;
    (ok ? run.log.accepted : run.log.rejected).push(`${run.provider.name}: ${original.rule} ${original.subject}: ${ok ? 'verified' : 'not verified'} after ${result.attempts + earlier.length} attempt(s)`);
    const history = [...earlier, ...result.history.map(h => ({ ...h, attempt: h.attempt + earlier.length }))];
    return result.finding.suggestedPatch ? { ...result.finding, suggestedPatch: { ...result.finding.suggestedPatch, repair: { attempts: result.attempts + earlier.length, feedback: history } } } : result.finding;
}

/** Unified diff of two texts (uses diff(1) when available). */
export function unifiedDiff(file: string, before: string, after: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'provenflow-diff-'));
    try {
        writeFileSync(join(dir, 'a'), before);
        writeFileSync(join(dir, 'b'), after);
        const out = spawnSync('diff', ['-u', '--label', `a/${file}`, '--label', `b/${file}`, join(dir, 'a'), join(dir, 'b')], { encoding: 'utf8' });
        if (out.stdout) return out.stdout;
    } catch {
        // fall through
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
    return `--- a/${file}\n+++ b/${file}\n(diff unavailable)\n`;
}
