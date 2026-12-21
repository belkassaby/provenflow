import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    compilePolicy,
    epistemicVerdict,
    generatePython,
    generateSmv,
    matchResults,
    modelSpecs,
    parseDiagram,
    Semantics,
    serializeDiagram,
    smvExpression,
    UNKNOWN,
    type Trace
} from '../src/index.js';

const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0);

/** A payment: `checked` is unknown after the call to an external fraud service. */
const PAYMENT = `diagram payment
attributes {
  checked : boolean;
  amount  : { small, large };
}
initial state created { checked = FALSE, amount = small }
state screened { checked = unknown, amount = large }
state paid { checked = TRUE }
state refunded { checked = TRUE }
created -> screened : "screen";
screened -> paid : "pay" when is_known(checked) & checked;
paid -> refunded : "refund";
refunded -> refunded;
INVARSPEC NAME known_paid := state = paid -> is_known(checked);
FORBIDDEN NAME no_unchecked_pay := state = paid UNLESS O checked;
OBLIGATED NAME screen_first := state = screened BEFORE state = paid;
PERMITTED NAME can_refund := state = refunded;
`;

const errors = (outcome: Awaited<ReturnType<typeof parseDiagram>>) => outcome.diagnostics.filter(d => d.severity === 'error').map(d => d.message);

describe('unknown attribute values', () => {
    it('parse into the model and print back unchanged', async () => {
        const outcome = await parseDiagram(PAYMENT);
        expect(errors(outcome)).toEqual([]);
        expect(outcome.model.states.find(s => s.name === 'screened')?.values['checked']).toBe(UNKNOWN);
        const again = await parseDiagram(serializeDiagram(outcome.model));
        expect(errors(again)).toEqual([]);
        expect(again.model).toEqual(outcome.model);
    });

    it('leave the attribute free in nuXmv, with known__a false where it is unknown', async () => {
        const { model } = await parseDiagram(PAYMENT);
        const smv = generateSmv(model).text;
        expect(smv).not.toMatch(/state = screened : (TRUE|FALSE);/);
        expect(smv).toContain('known__checked := !(state in {screened});');
        expect(smv).toContain('state = paid -> known__checked');
        expect(smvExpression('is_unknown(checked) | is_known( amount )')).toBe('!known__checked | known__amount');
    });

    it('match nuXmv results whose echo has known__a for is_known(a)', async () => {
        const { model } = await parseDiagram(PAYMENT);
        const specs = modelSpecs(model);
        const matched = matchResults(specs, [{ category: 'invariant', property: '(state = paid -> known__checked)', verdict: 'true' }]);
        expect(matched[0]?.verdict).toBe('true');
    });

    it('are rejected as the initial value of a variable', async () => {
        const outcome = await parseDiagram('variables { n : 0..2 := unknown; }\ninitial state a\na -> a;');
        expect(errors(outcome).join(' ')).toMatch(/starts with a known value/);
    });

    it('warn on a guard that reads an unknown attribute without testing it', async () => {
        const outcome = await parseDiagram(PAYMENT.replace('when is_known(checked) & checked', 'when checked'));
        const warnings = outcome.diagnostics.filter(d => d.severity === 'warning').map(d => d.message);
        expect(warnings.join(' ')).toMatch(/reads 'checked', which 'screened' leaves unknown/);
        expect((await parseDiagram(PAYMENT)).diagnostics.filter(d => /leaves unknown/.test(d.message))).toEqual([]);
    });

    it('make a counterexample through them unknown, not false', async () => {
        const { model } = await parseDiagram(PAYMENT);
        const trace = (...states: string[]): Trace => ({ description: '', type: 'Counterexample', steps: states.map((state, i) => ({ id: `1.${i + 1}`, values: { state }, changed: ['state'] })) });
        expect(epistemicVerdict(model, 'false', trace('created', 'screened', 'paid'))).toEqual({ verdict: 'unknown', unknownAt: { step: 1, state: 'screened', attributes: ['checked'] } });
        expect(epistemicVerdict(model, 'false', trace('created', 'created')).verdict).toBe('false');
        expect(epistemicVerdict(model, 'true').verdict).toBe('true');
    });

    it('evaluate in three-valued logic: a guard on an unknown value may or may not hold', async () => {
        const { model } = await parseDiagram(PAYMENT.replace('when is_known(checked) & checked', 'when checked | amount = large'));
        const semantics = await Semantics.of(model);
        const screened = { state: 'screened', variables: {} };
        expect(semantics.guardTruth(1, screened)).toEqual({ low: true, high: true }); // amount = large settles it
        const strict = await Semantics.of((await parseDiagram(PAYMENT.replace('when is_known(checked) & checked', 'when checked & amount = large'))).model);
        expect(strict.guardTruth(1, screened)).toEqual({ low: false, high: true });
        const tested = await Semantics.of(model);
        expect(tested.guardTruth(0, { state: 'created', variables: {} })).toEqual({ low: true, high: true });
        expect(semantics.valuation(screened)['checked']).toBe(UNKNOWN);
    });
});

describe('deontic policies', () => {
    it('compile to invariants, past-time LTL and CTL', () => {
        expect(compilePolicy({ kind: 'FORBIDDEN', expression: 'state = paid' })).toEqual({ kind: 'INVARSPEC', name: 'forbidden_1', expression: '!(state = paid)' });
        expect(compilePolicy({ kind: 'FORBIDDEN', expression: 'state = paid', unless: 'checked' }, 1)).toEqual({ kind: 'INVARSPEC', name: 'forbidden_2', expression: '(state = paid) -> (checked)' });
        expect(compilePolicy({ kind: 'FORBIDDEN', expression: 'state = paid', unless: 'O checked' }).expression).toBe('G ((state = paid) -> (O checked))');
        expect(compilePolicy({ kind: 'OBLIGATED', expression: 'checked', before: 'state = paid' })).toEqual({ kind: 'LTLSPEC', name: 'obligated_1', expression: 'G ((state = paid) -> Y (O (checked)))' });
        expect(compilePolicy({ kind: 'OBLIGATED', expression: 'checked' }).kind).toBe('INVARSPEC');
        expect(compilePolicy({ kind: 'PERMITTED', name: 'refund', expression: 'state = refunded' })).toEqual({ kind: 'CTLSPEC', name: 'refund', expression: 'EF (state = refunded)' });
    });

    it('parse, print back, and reach nuXmv after the specifications', async () => {
        const { model } = await parseDiagram(PAYMENT);
        expect(model.policies?.map(p => p.kind)).toEqual(['FORBIDDEN', 'OBLIGATED', 'PERMITTED']);
        expect(serializeDiagram(model)).toContain('FORBIDDEN NAME no_unchecked_pay := state = paid UNLESS O checked;');
        const smv = generateSmv(model).text;
        expect(smv).toMatch(/LTLSPEC NAME no_unchecked_pay :=\s+G \(\(state = paid\) -> \(O checked\)\);/);
        expect(smv).toMatch(/LTLSPEC NAME screen_first :=\s+G \(\(state = paid\) -> Y \(O \(state = screened\)\)\);/);
        expect(smv).toMatch(/CTLSPEC NAME can_refund :=\s+EF \(state = refunded\);/);
        expect(modelSpecs(model).map(s => s.name)).toEqual(['known_paid', 'no_unchecked_pay', 'screen_first', 'can_refund']);
    });

    it('reject the future, a misplaced UNLESS or BEFORE, and the past in PERMITTED', async () => {
        const base = 'attributes { p : boolean; q : boolean; }\ninitial state a { p = TRUE, q = FALSE }\na -> a;\n';
        expect(errors(await parseDiagram(`${base}FORBIDDEN F p;`)).join(' ')).toMatch(/looks ahead/);
        expect(errors(await parseDiagram(`${base}OBLIGATED p UNLESS q;`)).join(' ')).toMatch(/UNLESS goes with FORBIDDEN/);
        expect(errors(await parseDiagram(`${base}FORBIDDEN p BEFORE q;`)).join(' ')).toMatch(/BEFORE goes with OBLIGATED/);
        expect(errors(await parseDiagram(`${base}PERMITTED O p;`)).join(' ')).toMatch(/no past-time operator/);
        expect(errors(await parseDiagram(`${base}FORBIDDEN p UNLESS O q;\nOBLIGATED q BEFORE p;\nPERMITTED p;`))).toEqual([]);
    });

    it('become runtime monitors in the generated Python, except PERMITTED', async () => {
        const { model } = await parseDiagram(PAYMENT);
        const py = await generatePython(model);
        const byName = new Map(py.monitors.map(m => [m.name, m]));
        expect(byName.get('no_unchecked_pay')?.monitored).toBe(true);
        expect(byName.get('screen_first')?.monitored).toBe(true);
        expect(byName.get('can_refund')?.monitored).toBe(false);
        expect(py.code).toContain('UNKNOWN = _Unknown()');
        expect(py.code).toContain('"checked": UNKNOWN');
    });
});

describe.skipIf(!python)('deontic monitors at run time (system Python)', () => {
    it('trip when a payment skips the screening, not on the verified path', async () => {
        const source = `diagram shop
attributes { checked : boolean; }
initial state created { checked = FALSE }
state screened { checked = unknown }
state paid { checked = TRUE }
created -> screened : "screen";
created -> paid : "pay now";
screened -> paid : "pay" when is_known(checked);
paid -> paid;
OBLIGATED NAME screen_first := state = screened BEFORE state = paid;
FORBIDDEN NAME unknown_paid := state = paid UNLESS is_known(checked);
`;
        const { model } = await parseDiagram(source);
        const py = await generatePython(model);
        const dir = mkdtempSync(join(tmpdir(), 'pflow-deontic-'));
        writeFileSync(join(dir, `${py.moduleName}.py`), py.code);
        const script = `
import ${py.moduleName} as m
good = m.${py.className}()
good.send("SCREEN", values={"checked": True})
good.send("PAY")
bad = m.${py.className}()
try:
    bad.send("PAY_NOW")
    print("no violation")
except Exception as e:
    print(type(e).__name__, str(e))
print("known", m.UNKNOWN is m.LABELS[m.State.SCREENED]["checked"])
`;
        const out = execFileSync(python!, ['-c', script], { cwd: dir, encoding: 'utf8' });
        expect(out).toMatch(/screen_first/);
        expect(out).toContain('known True');
    });
});
