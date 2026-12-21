/**
 * Repair feedback: why a finding stands, or why a candidate patch was not verified, in a form a
 * model or a coding agent can repair against rather than guess. A patch is never verified by what
 * an LLM says: the analysis is run again on the changed files (nuXmv or the explicit-state check,
 * every rule), then the build and tests (fixes.ts). When that rejects it, the failure becomes a
 * RepairFeedback:
 *
 * - the violated rule or property, the concrete counterexample (states and the code events that
 *   lead to them, with file and line), and what must hold after the change (MUST_HOLD, the
 *   property) or must not be reached (MUST_NOT_REACH, the states);
 * - the new findings the patch introduced, and the output of a failing build, type check or test;
 * - the edits allowed next: the files and line spans of the finding and its counterexample, and
 *   the properties that hold there now and must keep holding (invariants).
 *
 * The repair loop asks again with the feedback, at most `attempts` times; only a re-run of the
 * deterministic checks marks a patch verified.
 */
import type { Edit, Proposal, Rerun, RerunResult } from './fixes.js';
import { findingKey } from './incremental.js';
import type { Location } from './ir.js';
import type { ExtractedModel, Finding } from './models.js';
import type { SpecVerdict } from './verify.js';

/** LLM attempts at a fix, the first included (`--llm-repair-attempts`). */
export const DEFAULT_REPAIR_ATTEMPTS = 3;
/** Lines around a finding and its counterexample steps the next edit may touch. */
const SPAN = 30;
/** Characters kept of a failing check's output (its end, where the errors are). */
const OUTPUT_LIMIT = 4000;
const MAX_INVARIANTS = 12;

export interface RepairStep {
    state: string;
    /** The code event leading into the state. */
    event?: string;
    file?: string;
    line?: number;
}

export interface RepairViolation {
    rule: string;
    message: string;
    file?: string;
    line?: number;
    /** The model property, `name := expression`, when a model checker found it false. */
    property?: string;
    /** MUST_HOLD: the property the code has to satisfy after the change. */
    mustHold?: string;
    /** MUST_NOT_REACH: the states (code values) no run may reach. */
    mustNotReach?: string[];
    counterexample?: RepairStep[];
}

/**
 * reported: the finding itself (no patch yet); edit-mismatch: the edits do not apply to the files;
 * still-reported: the finding is still there; regression: the patch adds findings; build-failed:
 * the build, type check or tests fail on the changed project.
 */
export type RepairOutcome = 'reported' | 'edit-mismatch' | 'still-reported' | 'regression' | 'build-failed';

export interface AllowedEdits {
    files: string[];
    spans: Array<{ file: string; from: number; to: number }>;
    /** Properties true now in the models of those files: the change must keep them true. */
    invariants: string[];
}

export interface RepairFeedback {
    /** 0 for a finding before any patch, then 1, 2... for each rejected attempt. */
    attempt: number;
    finding: { rule: string; subject: string; file?: string; line?: number };
    outcome: RepairOutcome;
    summary: string;
    violations: RepairViolation[];
    diagnostics: Array<{ check: string; command: string; output: string }>;
    allowedNextEdits: AllowedEdits;
    /** The edits of the rejected attempt. */
    rejected?: Edit[];
}

/** A finding as a violation: its rule, place, property and counterexample. */
export function violationOf(f: Finding): RepairViolation {
    const expression = f.spec?.split(' := ').slice(1).join(' := ');
    const forbidden = !!expression && /^!\s*\(?\s*state\s*=/.test(expression);
    return {
        rule: f.rule,
        message: f.message,
        ...(f.loc ? { file: f.loc.file, line: f.loc.line } : {}),
        ...(f.spec ? { property: f.spec } : {}),
        ...(expression && !forbidden ? { mustHold: expression } : {}),
        ...(forbidden && f.states?.length ? { mustNotReach: f.states } : {}),
        ...(f.counterexample?.length ? { counterexample: f.counterexample.map(s => ({ state: s.state, ...(s.event ? { event: s.event } : {}), ...(s.loc ? { file: s.loc.file, line: s.loc.line } : {}) })) } : {})
    };
}

/** The places of a finding: its location, related places and counterexample steps. */
function placesOf(f: Finding): Location[] {
    return [f.loc, ...(f.related ?? []), ...(f.counterexample ?? []).map(s => s.loc)].filter((l): l is Location => !!l);
}

/** Where the next edit may go, and the properties it has to keep. */
export function allowedNextEdits(f: Finding, models: ExtractedModel[], verdicts: SpecVerdict[]): AllowedEdits {
    const places = placesOf(f);
    const files = [...new Set(places.map(l => l.file))];
    const spans = mergeSpans(places.map(l => ({ file: l.file, from: Math.max(1, l.line - SPAN), to: l.line + SPAN })));
    const touched = new Set(models.filter(m => m.id === f.model || m.loc?.file && files.includes(m.loc.file) || Object.values(m.evidence).some(list => list.some(e => e.loc && files.includes(e.loc.file)))).map(m => m.id));
    const invariants = verdicts
        .filter(v => touched.has(v.model) && v.verdict === 'true')
        .slice(0, MAX_INVARIANTS)
        .map(v => `${v.model}: ${v.spec} := ${v.expression}`);
    return { files, spans, invariants };
}

function mergeSpans(spans: AllowedEdits['spans']): AllowedEdits['spans'] {
    const sorted = [...spans].sort((a, b) => a.file.localeCompare(b.file) || a.from - b.from);
    const merged: AllowedEdits['spans'] = [];
    for (const s of sorted) {
        const last = merged[merged.length - 1];
        if (last && last.file === s.file && s.from <= last.to + 1) last.to = Math.max(last.to, s.to);
        else merged.push({ ...s });
    }
    return merged;
}

/** A finding before any patch: what a coding agent must make true, and where it may edit. */
export function findingFeedback(f: Finding, models: ExtractedModel[], verdicts: SpecVerdict[]): RepairFeedback {
    return { attempt: 0, finding: findingRef(f), outcome: 'reported', summary: f.message, violations: [violationOf(f)], diagnostics: [], allowedNextEdits: allowedNextEdits(f, models, verdicts) };
}

function findingRef(f: Finding): RepairFeedback['finding'] {
    return { rule: f.rule, subject: f.subject, ...(f.loc ? { file: f.loc.file, line: f.loc.line } : {}) };
}

/**
 * Why a patch was not verified: from the finding before the patch, the finding as verification
 * returned it, and the re-run of the analysis on the changed files (none when the edits did not
 * apply). Undefined when the patch was verified or none was checked.
 */
export function patchFeedback(attempt: number, original: Finding, checked: Finding, rerun: RerunResult | undefined, before: Finding[]): RepairFeedback | undefined {
    const patch = checked.suggestedPatch;
    if (!patch || patch.verified) return undefined;
    const base = { attempt, finding: findingRef(original), summary: patch.note, ...(patch.edits?.length ? { rejected: patch.edits } : {}) };
    if (!rerun) return { ...base, outcome: 'edit-mismatch', violations: [violationOf(original)], diagnostics: [], allowedNextEdits: allowedNextEdits(original, [], []) };
    const known = new Set(before.map(findingKey));
    const still = rerun.findings.find(x => findingKey(x) === findingKey(original));
    const added = rerun.findings.filter(x => !known.has(findingKey(x)) && x.severity !== 'info');
    const failed = (patch.checks ?? []).filter(c => !c.ok);
    const outcome: RepairOutcome = failed.length > 0 ? 'build-failed' : still ? 'still-reported' : 'regression';
    return {
        ...base,
        outcome,
        violations: [...(still ? [still] : []), ...added].map(violationOf),
        diagnostics: failed.map(c => ({ check: c.name, command: c.command, output: c.output.length > OUTPUT_LIMIT ? `…${c.output.slice(-OUTPUT_LIMIT)}` : c.output })),
        allowedNextEdits: allowedNextEdits(original, rerun.models, rerun.verdicts)
    };
}

/** A re-run that remembers its last result, for the feedback of a rejected patch. */
export function recordingRerun(rerun: Rerun): { rerun: Rerun; take(): RerunResult | undefined } {
    let last: RerunResult | undefined;
    return {
        rerun: async overrides => (last = await rerun(overrides)),
        take: () => {
            const result = last;
            last = undefined;
            return result;
        }
    };
}

export interface RepairResult {
    /** The finding with the last patch tried (verified or not), its feedback history attached. */
    finding: Finding;
    history: RepairFeedback[];
    attempts: number;
}

/**
 * Proposes, verifies, and proposes again with the feedback, until a patch is verified, nothing is
 * proposed, or `attempts` patches were tried. `check` runs the deterministic verification and
 * returns the analysis re-run it made.
 */
export async function repairLoop(
    finding: Finding,
    attempts: number,
    propose: (history: RepairFeedback[]) => Promise<Proposal | undefined>,
    check: (proposal: Proposal) => Promise<{ finding: Finding; rerun?: RerunResult }>,
    before: Finding[],
    onRejected?: (feedback: RepairFeedback) => void
): Promise<RepairResult> {
    const history: RepairFeedback[] = [];
    let last = finding;
    let tried = 0;
    while (tried < Math.max(1, attempts)) {
        const proposal = await propose(history);
        if (!proposal) break;
        tried++;
        const checked = await check(proposal);
        last = checked.finding;
        const feedback = patchFeedback(tried, finding, last, checked.rerun, before);
        if (!feedback) break;
        history.push(feedback);
        onRejected?.(feedback);
    }
    return { finding: withHistory(last, history, tried), history, attempts: tried };
}

function withHistory(f: Finding, history: RepairFeedback[], attempts: number): Finding {
    if (!f.suggestedPatch || attempts === 0) return f;
    return { ...f, suggestedPatch: { ...f.suggestedPatch, repair: { attempts, feedback: history } } };
}

/** The feedback for the LLM's next attempt: the last rejection in full, the earlier ones in a line. */
export function repairPrompt(history: RepairFeedback[]): string[] {
    const last = history[history.length - 1];
    if (!last) return [];
    const earlier = history.slice(0, -1).map(h => `attempt ${h.attempt}: ${h.outcome} (${h.violations.map(v => v.rule).join(', ') || h.diagnostics.map(d => d.check).join(', ')})`);
    return [
        `Your earlier change${history.length > 1 ? 's were' : ' was'} rejected by the deterministic checks (the analysis and model checker on the changed code, then the build and tests). Repair against this exact feedback; do not propose a rejected change again.${earlier.length ? ` Earlier: ${earlier.join('; ')}.` : ''}`,
        `RepairFeedback:\n${JSON.stringify(last, null, 2)}`,
        'Edit only the files and line spans in allowedNextEdits, keep every property in allowedNextEdits.invariants true, make each mustHold hold and keep the code out of each mustNotReach state.'
    ];
}

/** RepairFeedback of findings, as a JSON block for a coding agent (the first `limit`). */
export function feedbackBlock(findings: Finding[], models: ExtractedModel[], verdicts: SpecVerdict[], limit = 5): string {
    if (findings.length === 0) return '';
    const shown = findings.slice(0, limit).map(f => findingFeedback(f, models, verdicts));
    const more = findings.length > limit ? ` (the first ${limit} of ${findings.length})` : '';
    return `RepairFeedback${more}: for each finding, what must hold after the change, the counterexample, and the lines and invariants an edit may touch.\n\`\`\`json\n${JSON.stringify(shown, null, 2)}\n\`\`\``;
}
