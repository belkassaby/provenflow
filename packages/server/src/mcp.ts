/**
 * `pflow mcp`: ProvenFlow as an MCP server (stdio, JSON-RPC 2.0, one message per line), so a coding
 * agent runs the same checks as CI before it opens a pull request:
 *
 * - `project_conventions`: what the code base expects (layers and what each may import, naming per
 *   language, complexity and size limits, patterns) — context to read before writing code;
 * - `find_existing_code`: functions of the project similar to a snippet the agent is about to
 *   write — so that it reuses a helper instead of re-implementing it;
 * - `review_changes`: the findings on the lines changed since a revision (default HEAD: the
 *   uncommitted work), with their fixes, and for each one to fix its RepairFeedback (repair.ts in
 *   extract): what must hold after the change, the counterexample, and the lines and invariants an
 *   edit may touch (also as structuredContent);
 * - `propose_fix`: the analysis's own verified fix for one finding, as a diff; with `llm`, the LLM's
 *   fix, repaired against the checks' RepairFeedback up to `attempts` times. A fix is verified only by
 *   re-running the analysis, the model checks and the build, never on the LLM's word; when none is,
 *   the RepairFeedback says why, for the agent to repair it itself.
 */
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import {
    changeContext,
    DEFAULT_REPAIR_ATTEMPTS,
    extractProject,
    feedbackBlock,
    findingFeedback,
    fixWithLlm,
    fixWithoutLlm,
    formatFindings,
    functionLabel,
    limitsFor,
    projectReader,
    providerFromSpec,
    PROVENFLOW_VERSION,
    qualitySection,
    runReview,
    similarToSnippet,
    STANDARDS,
    type ExtractionResult,
    type Finding,
    type RepairFeedback
} from '@provenflow/extract';

/** A tool's answer: text, and optionally the same as JSON (MCP structuredContent). */
type ToolOutput = string | { text: string; structured: Record<string, unknown> };

interface Tool {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    run: (args: Record<string, unknown>) => Promise<ToolOutput>;
}

const path = (args: Record<string, unknown>) => resolve(typeof args['path'] === 'string' ? args['path'] : process.cwd());
const quick = { analyzers: false, confirm: false, quickFixes: 0, llmFixes: 0 } as const;

const TOOLS: Tool[] = [
    {
        name: 'project_conventions',
        description: 'The conventions this code base is checked against: layers and what each may import, naming styles per language, complexity and size limits, declared design patterns. Read it before writing code.',
        inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Project folder (default: the current directory).' } } },
        run: async args => conventions(await extractProject(path(args), quick))
    },
    {
        name: 'find_existing_code',
        description: 'Functions of the project similar to a code snippet (shared tokens): call it before writing a helper, to reuse one that exists instead of duplicating it.',
        inputSchema: { type: 'object', properties: { path: { type: 'string' }, code: { type: 'string', description: 'The function or snippet about to be written.' }, language: { type: 'string', description: 'File extension of the snippet, e.g. ts, py.' } }, required: ['code'] },
        run: async args => {
            const result = await extractProject(path(args), quick);
            const matches = similarToSnippet(result.facts.functions, projectReader(result.root), String(args['code'] ?? ''), `snippet.${String(args['language'] ?? 'ts')}`);
            if (!matches.length) return 'No similar function in the project (none shares half of its tokens with the snippet).';
            return matches.map(m => `${Math.round(m.similarity * 100)}% ${functionLabel(m.fn)} (${m.fn.loc.file}:${m.fn.loc.line}, ${m.fn.lines} lines)`).join('\n');
        }
    },
    {
        name: 'review_changes',
        description: 'ProvenFlow review of the lines changed since a git revision (default HEAD: uncommitted work): duplicated code, complexity, naming, dependencies, state machines, resource leaks, layers, patterns. Each finding has a fix. Fix the errors and warnings before committing.',
        inputSchema: { type: 'object', properties: { path: { type: 'string' }, base: { type: 'string', description: 'Git revision to compare with (default HEAD).' }, files: { type: 'boolean', description: 'Report on the whole changed files, not only the changed lines.' }, analyzers: { type: 'boolean', description: 'Also run the installed analysers (Semgrep, Infer...): slower.' } } },
        run: async args => {
            const run = await runReview(path(args), { ...quick, analyzers: args['analyzers'] === true, base: typeof args['base'] === 'string' ? args['base'] : 'HEAD', scope: args['files'] === true ? 'files' : 'lines', failOn: 'warning' });
            const head = run.relevant.length ? `${run.relevant.length} finding(s) on the changed code (${run.failing.length} to fix before committing):` : 'No finding on the changed code.';
            const { models, verdicts } = run.result;
            const text = [head, ...run.extras, '', formatFindings({ ...run.result, findings: run.relevant }), '', feedbackBlock(run.failing, models, verdicts)].join('\n').trim();
            return { text, structured: { failing: run.failing.length, findings: run.failing.map(f => findingFeedback(f, models, verdicts)) } };
        }
    },
    {
        name: 'propose_fix',
        description: 'The verified automatic fix ProvenFlow can make for one finding (from review_changes), as a diff; or a draft saying where the code has to change.',
        inputSchema: {
            type: 'object',
            properties: {
                path: { type: 'string' },
                rule: { type: 'string' },
                file: { type: 'string' },
                line: { type: 'number' },
                llm: { type: 'string', description: 'Ask this LLM for the fix (anthropic:<model>, openai:<model>, ollama:<model>) instead of the automatic fix.' },
                attempts: { type: 'number', description: `With llm: changes to try, each rejected one repaired against its RepairFeedback (default ${DEFAULT_REPAIR_ATTEMPTS}).` }
            },
            required: ['rule', 'file']
        },
        run: async args => {
            const root = path(args);
            const ctx = await changeContext(root, quick);
            const findings = ctx.baseline.findings.filter(f => f.rule === args['rule'] && f.loc?.file === args['file']);
            const finding = findings.sort((a, b) => Math.abs((a.loc?.line ?? 0) - Number(args['line'] ?? 0)) - Math.abs((b.loc?.line ?? 0) - Number(args['line'] ?? 0)))[0];
            if (!finding) return `No ${String(args['rule'])} finding in ${String(args['file'])}.`;
            const change = typeof args['llm'] === 'string' ? await fixWithLlm(ctx, finding, providerFromSpec(args['llm']), undefined, Number(args['attempts'] ?? DEFAULT_REPAIR_ATTEMPTS)) : await fixWithoutLlm(ctx, finding, quick);
            return fixOutput(change.finding, change.error, findingFeedback(finding, ctx.baseline.models, ctx.baseline.verdicts));
        }
    }
];

/** A proposed fix: the diff when verified; otherwise why not, with the RepairFeedback to repair against. */
function fixOutput(finding: Finding, error: string | undefined, reported: RepairFeedback): ToolOutput {
    const p = finding.suggestedPatch;
    const feedback = p?.repair?.feedback.length ? p.repair.feedback : [reported];
    const structured = { verified: p?.verified === true, by: p?.by, attempts: p?.repair?.attempts ?? (p ? 1 : 0), diff: p?.diff, feedback: p?.verified ? [] : feedback };
    if (!p || error) return { text: `${error ?? 'No change proposed.'}\n\n${json(feedback)}`, structured };
    const head = `${p.verified ? 'Verified' : 'Not verified'} (${p.by ?? 'quick fix'}${p.repair ? `, ${p.repair.attempts} attempt(s)` : ''}): ${p.note}\n\n${p.diff}`;
    return { text: p.verified ? head : `${head}\n\nWhy it was rejected (RepairFeedback):\n${json(feedback)}`, structured };
}

function json(value: unknown): string {
    return `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}

function conventions(result: ExtractionResult): string {
    const config = result.config;
    const out: string[] = ['# Conventions of this code base', ''];
    if (config.layers?.length) {
        out.push('## Layers (an import outside these rules fails the check)', '');
        for (const l of config.layers) out.push(`- ${l.name} (${l.paths.join(', ')}): may import ${l.mayImport?.length ? l.mayImport.join(', ') : 'no other layer'}${l.style ? `; ${l.style} style` : ''}`);
        out.push('');
    }
    const languages = [...new Set(result.facts.modules.filter(m => !m.isTest).map(m => m.language))];
    out.push('## Per language', '');
    for (const language of languages) {
        const s = STANDARDS[language];
        const limits = limitsFor(config, language);
        const naming = result.quality.conventions.filter(c => c.language === language).map(c => `${c.kind} ${c.style}`);
        const complexity = config.languages?.[language]?.complexity ?? (config.complexity || undefined) ?? s.limits;
        out.push(`- ${language}: naming ${naming.join(', ') || 'see the style guide'} (${s.guide}); functions up to ${limits.functionLines} lines and ${limits.functionParams} parameters; Cognitive Complexity up to ${complexity.cognitive ?? s.limits.cognitive}, nesting up to ${complexity.nesting ?? s.limits.nesting}.`);
    }
    out.push('', '## Duplication', '', 'No copied block of 10 lines or more, and no function re-implementing an existing one: search with find_existing_code before writing a helper.', '');
    if (config.patterns?.length) {
        out.push('## Declared design patterns', '');
        for (const p of config.patterns) out.push(`- ${p.subject}: ${p.pattern}`);
        out.push('');
    }
    out.push(qualitySection(result));
    return out.join('\n');
}

export async function serveMcp(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
    const send = (message: unknown) => output.write(`${JSON.stringify(message)}\n`);
    const lines = createInterface({ input });
    for await (const line of lines) {
        if (!line.trim()) continue;
        let request: { id?: number | string; method?: string; params?: Record<string, unknown> };
        try {
            request = JSON.parse(line);
        } catch {
            send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
            continue;
        }
        const reply = await handle(request.method ?? '', request.params ?? {});
        if (request.id === undefined) continue; // a notification
        send(reply.error ? { jsonrpc: '2.0', id: request.id, error: reply.error } : { jsonrpc: '2.0', id: request.id, result: reply.result });
    }
}

async function handle(method: string, params: Record<string, unknown>): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
    switch (method) {
        case 'initialize':
            return {
                result: {
                    protocolVersion: typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '2025-06-18',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'provenflow', version: PROVENFLOW_VERSION },
                    instructions: 'Call project_conventions before writing code, find_existing_code before writing a helper, and review_changes before committing; fix its errors and warnings.'
                }
            };
        case 'ping':
            return { result: {} };
        case 'tools/list':
            return { result: { tools: TOOLS.map(({ run: _run, ...t }) => t) } };
        case 'tools/call': {
            const tool = TOOLS.find(t => t.name === params['name']);
            if (!tool) return { error: { code: -32602, message: `Unknown tool ${String(params['name'])}` } };
            try {
                const output = await tool.run((params['arguments'] as Record<string, unknown>) ?? {});
                if (typeof output === 'string') return { result: { content: [{ type: 'text', text: output }] } };
                return { result: { content: [{ type: 'text', text: output.text }], structuredContent: output.structured } };
            } catch (error) {
                return { result: { content: [{ type: 'text', text: (error as Error).message }], isError: true } };
            }
        }
        default:
            return method.startsWith('notifications/') ? {} : { error: { code: -32601, message: `Method not found: ${method}` } };
    }
}

