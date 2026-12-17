import { describe, expect, it } from 'vitest';
import { withoutConstantHtml } from '../src/constant-html.js';
import type { Finding } from '../src/index.js';

const FILES: Record<string, string> = {
    'src/model-info.ts': `export const MODEL_INFO: Record<string, string> = {
    tiny: 'Fast, <b>2-D</b> only.',
    large: \`Slow, <i>accurate</i>.\`
};
export let editable = '<b>x</b>';
`,
    'src/dialog.ts': `import { MODEL_INFO, editable } from './model-info';
const HINT = '<p>Pick a model.</p>';
export class Dialog {
    constructor(private readonly el: HTMLElement, private readonly id: () => string) {}
    showInfo(): void {
        const info = MODEL_INFO[this.id()];
        this.el.innerHTML = info ?? '';
    }
    showHint(): void {
        this.el.innerHTML = \`\${HINT}<hr>\`;
    }
    showName(name: string): void {
        this.el.innerHTML = name;
    }
    showEditable(): void {
        this.el.innerHTML = editable;
    }
    showShadowed(HINT: string): void {
        this.el.innerHTML = HINT;
    }
    showHtml(html: string): void {
        this.el.insertAdjacentHTML('beforeend', html);
    }
}
`
};

const semgrep = (line: number): Finding =>
    ({ rule: 'semgrep:js-xss-inner-html', category: 'security', severity: 'warning', subject: 'CWE-79', message: 'm', fix: 'f', loc: { file: 'src/dialog.ts', line }, source: 'semgrep' }) as Finding;

describe('markup written from a constant', () => {
    it('drops the markup findings whose value is the code’s own constant text, and keeps the others', () => {
        const lines = [7, 10, 13, 16, 19, 22];
        const kept = withoutConstantHtml(lines.map(semgrep), f => FILES[f]);
        // 7: a constant table imported from the project; 10: a template of module constants.
        // 13: a parameter; 16: an exported let; 19: a parameter shadowing the constant; 22: a parameter.
        expect(kept.map(f => f.loc!.line)).toEqual([13, 16, 19, 22]);
    });

    it('keeps findings of other rules and tools on the same line', () => {
        const other = { ...semgrep(7), rule: 'taint-xss', source: 'analysis' } as Finding;
        expect(withoutConstantHtml([other], f => FILES[f])).toEqual([other]);
    });
});
