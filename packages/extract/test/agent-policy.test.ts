import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { agentPolicyFindings, agentPolicyProblems, agentPolicyText, dependencyLines, reviewComments, runReview, sarif, type AgentChange, type AgentDeonticPolicy, type Finding } from '../src/index.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/agent-policy', import.meta.url));

describe('deontic policies for agent-written code', () => {
    it('are FORBIDDEN e UNLESS c or OBLIGATED c BEFORE e, with known names', () => {
        expect(agentPolicyText({ forbidden: 'new-dependency', unless: ['lockfile-changed', 'osv-checked'] })).toBe('FORBIDDEN new-dependency UNLESS lockfile-changed AND osv-checked');
        expect(agentPolicyText({ obligated: 'test-changed', before: 'dynamic-import' })).toBe('OBLIGATED test-changed BEFORE dynamic-import');
        expect(agentPolicyProblems({ forbidden: 'facade-bypass' })).toEqual([]);
        expect(agentPolicyProblems({})).toEqual(['give one of "forbidden" (an event) or "obligated" (a condition)']);
        expect(agentPolicyProblems({ obligated: 'test-changed', unless: 'osv-checked' })).toEqual(['"unless" goes with "forbidden"']);
        expect(agentPolicyProblems({ forbidden: 'new-dependency', before: 'facade-bypass' })).toEqual(['"before" goes with "obligated"']);
        expect(agentPolicyProblems({ forbidden: 'eval' as never, unless: 'reviewed' as never })[0]).toMatch(/unknown event "eval"/);
        expect(() => agentPolicyFindings([{ name: 'bad', obligated: 'nope' as never }], change())).toThrow(/agents.deontic\[0\] \(bad\): unknown condition "nope"/);
    });

    it('reads the dependencies of the manifests, with their lines', () => {
        expect(dependencyLines('package.json', '{\n  "scripts": {\n    "zod": "x"\n  },\n  "dependencies": {\n    "zod": "^3",\n    "@a/b": "1"\n  }\n}')).toEqual(new Map([['zod', 6], ['@a/b', 7]]));
        expect(dependencyLines('requirements-dev.txt', '# tools\nrequests>=2\npytest\n-e .\n')).toEqual(new Map([['requests', 2], ['pytest', 3]]));
        expect(dependencyLines('pyproject.toml', '[project]\nname = "x"\nrequires-python = ">=3.11"\ndependencies = [\n  "httpx>=0.27",\n  "rich",\n]\n[tool.poetry.dependencies]\npython = "^3.11"\nnumpy = "^2"\n')).toEqual(
            new Map([['httpx', 5], ['rich', 6], ['numpy', 10]])
        );
        expect(dependencyLines('Cargo.toml', '[package]\nname = "x"\n[dependencies]\nserde = "1"\n')).toEqual(new Map([['serde', 4]]));
        expect(dependencyLines('go.mod', 'module x\nrequire (\n\tgithub.com/pkg/errors v0.9.1\n)\nrequire golang.org/x/sync v0.7.0\n')).toEqual(new Map([['github.com/pkg/errors', 3], ['golang.org/x/sync', 5]]));
    });

    it('report each event on agent-written lines whose conditions do not hold, with its counterexample', () => {
        const forbid: AgentDeonticPolicy = { name: 'locked_deps', forbidden: 'new-dependency', unless: ['lockfile-changed', 'osv-checked'] };
        const [v, ...rest] = agentPolicyFindings([forbid], change());
        expect(rest).toEqual([]);
        expect(v).toMatchObject({ rule: 'agent-policy-violated', severity: 'error', subject: 'locked_deps: left-pad', loc: { file: 'package.json', line: 5 } });
        expect(v.message).toBe('Agent-written code violates locked_deps (FORBIDDEN new-dependency UNLESS lockfile-changed AND osv-checked): it adds the dependency left-pad to package.json, and no lockfile changed, and osv.dev was not asked (--osv, or advisories.osv).');
        expect(v.counterexample!.map(s => s.state)).toEqual(['agent_change', 'new_dependency', 'condition_unmet', 'condition_unmet', 'violated']);
        // A lockfile and osv.dev with nothing to say: the policy holds. A report on the package: it does not.
        const locked = change({ changed: new Map([...change().changed, ['package-lock.json', new Set([1])]]), osv: true });
        expect(agentPolicyFindings([forbid], locked)).toEqual([]);
        const reported = { ...locked, findings: [{ rule: 'vulnerable-dependency', source: 'osv', subject: 'left-pad@1.3.0' } as Finding] };
        expect(agentPolicyFindings([forbid], reported)[0].message).toMatch(/, and osv.dev reports left-pad\.$/);
        // The same dependency added by a person is not the agent's.
        expect(agentPolicyFindings([forbid], change({ agent: new Map([['src/job.ts', new Set([9])]]) }))).toEqual([]);
    });

    it('find state written as unknown values, bypassed facades and run-time imports, and oblige tests', () => {
        const policies: AgentDeonticPolicy[] = [{ forbidden: 'unknown-state-write', severity: 'warning', reason: 'Parse the status first.' }, { forbidden: 'facade-bypass' }, { obligated: 'test-changed', before: 'dynamic-import' }, { name: 'tested', obligated: 'test-changed' }];
        const found = agentPolicyFindings(policies, change());
        expect(found.map(f => [f.subject, f.severity, f.loc?.line])).toEqual([
            ['agent_policy_1: status', 'warning', 9],
            ['agent_policy_2: src/job.ts -> core', 'error', 2],
            ['agent_policy_3: src/job.ts', 'error', 12],
            ['tested: package.json', 'error', 5]
        ]);
        expect(found[0].fix).toBe('Parse the status first.');
        expect(found[0].message).toMatch(/Job.restore sets status to a computed value \(`this.status = JSON.parse\(text\).status;`\)/);
        expect(agentPolicyFindings(policies, change({ changed: new Map([...change().changed, ['test/job.test.ts', new Set([1])]]) })).map(f => f.subject)).toEqual(['agent_policy_1: status', 'agent_policy_2: src/job.ts -> core']);
    });
});

/** A change by an agent: a new dependency on package.json:5, a computed status write on src/job.ts:9, a facade bypass on :2 and a dynamic import on :12. */
function change(over: Partial<AgentChange> = {}): AgentChange {
    const loc = (line: number) => ({ file: 'src/job.ts', line });
    return {
        agent: new Map([
            ['package.json', new Set([5])],
            ['src/job.ts', new Set([2, 9, 12])]
        ]),
        changed: new Map([
            ['package.json', new Set([5])],
            ['src/job.ts', new Set([2, 9, 12])]
        ]),
        commits: ['abc123'],
        facts: {
            writes: [
                { variable: 'status', targets: null, sources: null, event: 'Job.restore', loc: loc(9), afterAwait: false, text: '        this.status = JSON.parse(text).status;' },
                { variable: 'status', targets: ['done'], sources: null, event: 'Job.finish', loc: loc(12), afterAwait: false, text: "this.status = 'done';" }
            ],
            modules: [{ file: 'src/job.ts', imports: [], exports: [], dynamicImports: [{ specifier: 'name', loc: loc(12), typeOnly: false }] } as never]
        },
        findings: [{ rule: 'facade-bypassed', category: 'architecture', severity: 'warning', subject: 'src/job.ts -> core', message: 'src/job.ts reaches into core (../core/impl) instead of importing its entry module core/index.ts.', fix: '', loc: loc(2), source: 'graph' }],
        osv: false,
        read: file => (file === 'package.json' ? '{\n    "dependencies": {\n        "zod": "^3.23.0",\n\n        "left-pad": "^1.3.0"\n    }\n}\n' : undefined),
        readBase: file => (file === 'package.json' ? '{\n    "dependencies": {\n        "zod": "^3.23.0"\n    }\n}\n' : undefined),
        ...over
    };
}

describe('the deontic gate in a review', () => {
    it('fails an agent change that breaks a policy, with the trace in the comment and in SARIF', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'provenflow-deontic-'));
        try {
            cpSync(FIXTURE, dir, { recursive: true });
            const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Jane', GIT_AUTHOR_EMAIL: 'jane@example.org', GIT_COMMITTER_NAME: 'Jane', GIT_COMMITTER_EMAIL: 'jane@example.org' } });
            git('init', '-q');
            git('add', '.');
            git('commit', '-qm', 'base');
            writeFileSync(join(dir, 'package.json'), '{\n    "name": "agent-policy-fixture",\n    "private": true,\n    "dependencies": {\n        "left-pad": "^1.3.0",\n        "zod": "^3.23.0"\n    }\n}\n');
            writeFileSync(
                join(dir, 'src/job.ts'),
                `// A job whose status the models follow; the tests add an agent's change to it.\nexport type Status = 'idle' | 'running' | 'done';\n\nexport class Job {\n    status: Status = 'idle';\n\n    start(): void {\n        if (this.status === 'idle') this.status = 'running';\n    }\n\n    finish(): void {\n        if (this.status === 'running') this.status = 'done';\n    }\n\n    restore(text: string): void {\n        this.status = JSON.parse(text).status;\n    }\n}\n`
            );
            git('add', '.');
            git('commit', '-qm', 'Restore jobs\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
            const deontic: AgentDeonticPolicy[] = [{ name: 'locked_deps', forbidden: 'new-dependency', unless: 'lockfile-changed' }, { name: 'known_state', forbidden: 'unknown-state-write' }];
            const run = await runReview(dir, { analyzers: false, confirm: false, base: 'HEAD~1', failOn: 'error', config: { agents: { deontic, requireTests: false } } });
            const violations = run.failing.filter(f => f.rule === 'agent-policy-violated');
            expect(violations.map(f => [f.subject, `${f.loc?.file}:${f.loc?.line}`])).toEqual([
                ['locked_deps: left-pad', 'package.json:5'],
                ['known_state: Job.status', 'src/job.ts:16']
            ]);
            expect(run.extras.join('\n')).toMatch(/Deontic policies for agent-written code: FORBIDDEN new-dependency UNLESS lockfile-changed; FORBIDDEN unknown-state-write: 2 violation\(s\)\./);
            const comments = reviewComments(violations, run.changed!, () => undefined);
            expect(comments[0].body).toMatch(/<summary>Counterexample<\/summary>[\s\S]*`it adds the dependency left-pad to package.json` → \*\*new_dependency\*\* \(package.json:5\)[\s\S]*`no lockfile changed` → \*\*condition_unmet\*\*/);
            const report = sarif({ ...run.result, findings: violations }) as { runs: Array<{ results: Array<{ codeFlows?: Array<{ threadFlows: Array<{ locations: Array<{ location: { message: { text: string }; physicalLocation?: unknown } }> }> }> }> }> };
            const flow = report.runs[0].results[1].codeFlows![0].threadFlows[0].locations;
            expect(flow.map(l => l.location.message.text)).toEqual([
                '0. 1 commit(s) by coding agents -> agent_change',
                '1. Job.restore sets Job.status to a computed value (`this.status = JSON.parse(text).status;`), a state the models cannot know -> unknown_state_write',
                '2. FORBIDDEN unknown-state-write -> violated'
            ]);
            expect(flow[1].location.physicalLocation).toEqual({ artifactLocation: { uri: 'src/job.ts' }, region: { startLine: 16 } });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 120_000);
});
