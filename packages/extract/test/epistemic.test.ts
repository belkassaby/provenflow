import { fileURLToPath } from 'node:url';
import { generateSmv, parseDiagram, serializeDiagram, UNKNOWN } from '@provenflow/language';
import { describe, expect, it } from 'vitest';
import { extractProject, verifyModels, type ExtractionResult, type ExtractedModel, type ProvenflowConfig } from '../src/index.js';

const ROOT = fileURLToPath(new URL('./fixtures/epistemic', import.meta.url));
const CONFIG: ProvenflowConfig = {
    layers: [
        { name: 'core', paths: ['src/core/**'], mayImport: [] },
        { name: 'ui', paths: ['src/ui/**'], mayImport: ['core'] }
    ]
};

let cached: ExtractionResult | undefined;
const extract = async () => (cached ??= await extractProject(ROOT, { analyzers: false, config: CONFIG }));
const model = (r: ExtractionResult, subject: string) => r.models.find(m => m.subject.startsWith(subject))!;

describe('what the code does at run time is unknown, not assumed', () => {
    it('a computed write goes to a state whose value is unknown, which may lead to any value', async () => {
        const m = model(await extract(), 'Job.status');
        const computed = m.model.states.find(s => m.values[s.name] === '<computed>')!;
        expect(computed.values['code_value']).toBe(UNKNOWN);
        expect(m.model.states.find(s => s.name === 'idle')?.values['code_value']).toBe('idle');
        const edges = m.model.transitions.map(t => `${t.source}->${t.target}`);
        expect(edges).toEqual(expect.arrayContaining([`running->${computed.name}`, `${computed.name}->archived`]));
        expect(m.lowerBounds?.['reach_archived']).toBe('reach_archived_surely');
        // The model is an ordinary diagram: it parses, and nuXmv gets the DEFINE for is_known.
        const parsed = await parseDiagram(serializeDiagram(m.model));
        expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
        expect(generateSmv(m.model).text).toContain(`known__code_value := !(state in {${computed.name}})`);
    });

    it('a value only the computed write may set is neither reported unreachable nor proved reachable', async () => {
        const r = await extract();
        expect(r.findings.filter(f => f.rule === 'unreachable-state' && f.subject === 'Job.status')).toEqual([]);
        const archived = r.verdicts.find(v => v.model === model(r, 'Job.status').id && v.spec === 'reach_archived')!;
        expect(archived.verdict).toBe('unknown');
        expect(archived.unknownBecause).toMatch(/not known/);
        expect(r.verdicts.some(v => v.spec.endsWith('_surely'))).toBe(false);
        expect(r.notes.join(' ')).toMatch(/unknown, neither proved nor reported/);
    });

    it('a timer handed to code the analysis does not follow is not reported as leaked; one kept is', async () => {
        const r = await extract();
        const leaks = r.findings.filter(f => f.rule === 'resource-leak').map(f => f.subject);
        expect(leaks.some(s => s.startsWith('Ticker'))).toBe(true);
        expect(leaks.some(s => s.startsWith('Poller'))).toBe(false);
        const poller = model(r, 'Poller interval');
        expect(poller.model.states.find(s => s.name === 'handed_off')?.values['holds_resource']).toBe(UNKNOWN);
        expect(poller.notes.join(' ')).toMatch(/passes this\.timer to code the analysis does not follow/);
        expect(r.facts.resources.some(o => o.op === 'hand-off' && o.handle === 'this.timer' && o.loc.line === 15)).toBe(true);
    });

    it('a layer cycle through a dynamic import is unknown, not an error', async () => {
        const r = await extract();
        const layers = r.models.find(m => m.kind === 'architecture')!;
        expect(layers.model.states.some(s => layers.values[s.name] === '<dynamic import>')).toBe(true);
        expect(r.findings.filter(f => f.rule === 'layer-cycle')).toEqual([]);
        const cycle = r.verdicts.find(v => v.model === 'architecture' && v.spec === 'no_cycle_core')!;
        expect(cycle.verdict).toBe('unknown');
        expect(r.facts.modules.find(m => m.file === 'src/core/job.ts')?.dynamicImports?.[0]?.specifier).toBe('name');
        // A dynamic import is not a dependency on a package called `name`.
        expect(r.findings.filter(f => f.category === 'dependencies' && f.message.includes("'name'"))).toEqual([]);
    });

    it('a counterexample through known states only is still false', async () => {
        const m: ExtractedModel = {
            id: 'm',
            kind: 'state-machine',
            subject: 'm',
            model: {
                name: 'm',
                attributes: [{ name: 'k', type: { kind: 'boolean' } }],
                variables: [],
                states: [
                    { name: 'a', initial: true, values: { k: 'TRUE' } },
                    { name: 'b', initial: false, values: { k: UNKNOWN } },
                    { name: 'bad', initial: false, values: { k: 'TRUE' } }
                ],
                transitions: [
                    { source: 'a', target: 'bad' },
                    { source: 'a', target: 'b' },
                    { source: 'b', target: 'bad' },
                    { source: 'bad', target: 'bad' }
                ],
                fairness: [],
                specs: [{ kind: 'INVARSPEC', name: 'never_bad', expression: '!(state = bad)' }]
            },
            evidence: {},
            origins: { never_bad: { rule: 'r', category: 'lifecycle', severity: 'warning', message: 'bad', fix: 'f', fallback: 'avoid', states: ['bad'] } },
            values: {},
            notes: []
        };
        const known = await verifyModels([m]);
        expect(known.verdicts[0].verdict).toBe('false');
        expect(known.findings.map(f => f.rule)).toEqual(['r']);
        const through = { ...m, model: { ...m.model, transitions: m.model.transitions.filter(t => !(t.source === 'a' && t.target === 'bad')) } };
        const unknown = await verifyModels([through]);
        expect(unknown.verdicts[0]).toMatchObject({ verdict: 'unknown', unknownBecause: 'the counterexample goes through b, where k is not known' });
        expect(unknown.findings).toEqual([]);
    });
});
