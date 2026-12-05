import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeQuality, extractProject, formatFindings, maskSecret, rdjson, sarif, webReport, writeOutputs, securityFindings, type ExtractionResult, type Finding, type ProvenflowConfig } from '../src/index.js';
import { isPlaceholder } from '../src/security/text.js';
import { looksRandom } from '../src/security/secrets.js';

// Every token below is made when the test runs: no secret-shaped literal sits in this file, so
// neither ProvenFlow's own check nor a host's push protection mistakes it for a leak.
function random(length: number, seed: number, alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'): string {
    let state = seed;
    let out = '';
    for (let i = 0; i < length; i++) {
        state = (state * 1103515245 + 12345) % 2147483648;
        out += alphabet[Math.floor(state / 65536) % alphabet.length];
    }
    return out;
}
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const join2 = (...parts: string[]) => parts.join('');

function scan(files: Record<string, string>, config: ProvenflowConfig = {}): Finding[] {
    return securityFindings(Object.keys(files), f => files[f], config);
}

const TOKENS: Array<[string, string]> = [
    ['AWS access key id', join2('AK', 'IA', random(16, 1, UPPER))],
    ['GitHub token', join2('gh', 'p_', random(36, 2))],
    ['GitHub fine-grained token', join2('github', '_pat_', random(22, 3), '_', random(59, 4))],
    ['GitLab token', join2('gl', 'pat-', random(20, 5))],
    ['Slack token', join2('xo', 'xb-', random(12, 6, '0123456789'), '-', random(24, 7))],
    ['Stripe live key', join2('sk', '_live_', random(24, 8))],
    ['Google API key', join2('AI', 'za', random(35, 9))],
    ['Anthropic API key', join2('sk-', 'ant-api03-', random(90, 10))],
    ['npm token', join2('np', 'm_', random(36, 11))],
    ['JWT', `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: '1234567890', name: 'someone' })}.${random(43, 12)}`]
];

describe('hardcoded secrets', () => {
    it.each(TOKENS)('finds a %s, and shows only its first characters', (label, token) => {
        const findings = scan({ 'src/config.ts': `export const value = '${token}';\n` });
        expect(findings).toHaveLength(1);
        const [f] = findings;
        expect(f).toMatchObject({ rule: 'hardcoded-secret', category: 'security', severity: 'error', subject: label, loc: { file: 'src/config.ts', line: 1 } });
        expect(JSON.stringify(f)).not.toContain(token);
        expect(JSON.stringify(f)).not.toContain(token.slice(6));
        expect(f.message).toContain(maskSecret(token));
        expect(f.fix).toMatch(/environment|secret store/);
        expect(f.fix).toMatch(/rotate/);
    });

    it('finds an AWS secret access key, a private key block and a connection string password', () => {
        const secret = random(40, 13, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/+');
        const pem = [`-----BEGIN ${'RSA PRIVATE'} KEY-----`, ...Array.from({ length: 4 }, (_, i) => random(64, 20 + i)), '-----END RSA PRIVATE KEY-----'].join('\n');
        const password = random(14, 14);
        const findings = scan({
            '.env': `AWS_SECRET_ACCESS_KEY=${secret}\n`,
            'deploy/id_rsa': `${pem}\n`,
            'src/db.py': `URL = "postgresql://app:${password}@db.internal.example.org:5432/shop"\n`,
            'src/key.ts': `const key = "${pem.split('\n').join('\\n')}";\n`
        });
        expect(findings.map(f => [f.loc!.file, f.subject])).toEqual([
            ['.env', 'AWS secret access key'],
            ['deploy/id_rsa', 'private key'],
            ['src/db.py', 'connection string password'],
            ['src/key.ts', 'private key']
        ]);
        const text = JSON.stringify(findings);
        for (const s of [secret, password, pem.split('\n')[1]]) expect(text).not.toContain(s);
    });

    it('finds random values assigned to names that hold secrets', () => {
        const value = `${random(18, 30)}!9`;
        const findings = scan({
            'src/a.ts': `const config = { apiKey: '${value}' };\nlet password: string = "${value}";\n`,
            'src/b.py': `client_secret = "${value}"\n`,
            'src/c.go': `dbPassword := "${value}"\n`,
            'config/app.yml': `service:\n  auth_token: ${value}\n`,
            'src/d.ts': `const AUTH_TOKEN = ${value};\n`
        });
        expect(findings.map(f => `${f.loc!.file}:${f.loc!.line}:${f.subject}`)).toEqual(['src/a.ts:1:apiKey', 'src/a.ts:2:password', 'src/b.py:1:client_secret', 'src/c.go:1:dbPassword', 'config/app.yml:2:auth_token']);
        expect(JSON.stringify(findings)).not.toContain(value);
    });

    it('leaves placeholders, references and ordinary strings alone', () => {
        const findings = scan({
            'src/a.ts': [
                `const key = '${join2('AKIA', 'IOSFODNN7', 'EXAMPLE')}';`,
                `const token = '${join2('gh', 'p_')}${'x'.repeat(36)}';`,
                `const password = 'changeme';`,
                `const apiKey = '<your-api-key>';`,
                `const secret = '\${SECRET_VALUE}';`,
                `const token = process.env.TOKEN;`,
                `const password = 'my-secret-password';`,
                `const passwordField = '${random(20, 40)}';`,
                `const tokenUrl = 'https://auth.example.org/oauth/token';`,
                `if (token === '${random(20, 41)}') {}`,
                `const apiKey = 'API_KEY_FROM_ENV';`,
                `const secret = 'abcdefgh12345678';`
            ].join('\n'),
            'src/db.ts': ['postgres://app:${DB_PASSWORD}@db.example.org/shop', 'postgres://postgres:postgres@db/shop', `mysql://root:${random(12, 42)}@localhost/app`].map(u => `connect('${u}');`).join('\n'),
            'src/jwt.ts': `const unsigned = '${b64url({ alg: 'none' })}.${b64url({ sub: 'someone-here' })}.${random(20, 43)}';\n`,
            'src/pem.ts': `const HEADER = /-----BEGIN ${'PRIVATE'} KEY-----/;\n`,
            'README.md': `token: ${join2('gh', 'p_', random(36, 44))}\n`,
            'package-lock.json': `{ "integrity": "${join2('gh', 'p_', random(36, 45))}" }\n`
        });
        expect(findings).toEqual([]);
    });

    it('recognises placeholders and random-looking values', () => {
        for (const p of ['changeme', 'xxxxxxxx', '<token>', '${VAR}', '{{ secrets.TOKEN }}', '%(password)s', '$TOKEN', 'YOUR_API_KEY', 'your-token-here', 'test-token-123', 'abcdef123456']) expect(isPlaceholder(p), p).toBe(true);
        expect(looksRandom(random(24, 50))).toBe(true);
        expect(looksRandom('user-password-input')).toBe(false);
        expect(looksRandom('superSecretValue')).toBe(false);
        expect(looksRandom('config.json')).toBe(false);
    });

    it('reports secrets in tests and fixtures as notes', () => {
        const token = join2('gh', 'p_', random(36, 60));
        const findings = scan({ 'src/auth.test.ts': `const t = '${token}';\n`, 'test/fixtures/app/settings.py': `TOKEN = "${token}"\n` });
        expect(findings.map(f => f.severity)).toEqual(['info', 'info']);
        expect(findings[0].message).toContain('test or a fixture');
    });

    it('masks all but a few characters', () => {
        expect(maskSecret('ghp_0123456789abcdefghij')).toBe('ghp_********');
        expect(maskSecret('abcdefghijkl')).toBe('ab********');
        expect(maskSecret('short')).toBe('********');
    });

    it('is turned off with security.secrets: false', () => {
        expect(scan({ 'src/a.ts': `const t = '${TOKENS[1][1]}';\n` }, { security: { secrets: false } })).toEqual([]);
    });
});

describe('the secrets in the outputs', () => {
    let root: string;
    let result: ExtractionResult;
    const token = join2('gh', 'p_', random(36, 70));

    beforeAll(async () => {
        root = mkdtempSync(join(tmpdir(), 'pflow-secrets-'));
        mkdirSync(join(root, 'src'));
        writeFileSync(join(root, 'src', 'client.ts'), `export const GITHUB = '${token}';\nexport function hello(): string {\n    return 'hi';\n}\n`);
        result = await extractProject(root, { analyzers: false, confirm: false });
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it('reaches the findings of an analysis, with the docs section as help', () => {
        expect(result.findings.filter(f => f.category === 'security').map(f => f.rule).sort()).toEqual(['hardcoded-secret']);
        const rule = (sarif(result) as { runs: Array<{ tool: { driver: { rules: Array<{ id: string; helpUri: string }> } } }> }).runs[0].tool.driver.rules.find(r => r.id === 'hardcoded-secret');
        expect(rule?.helpUri).toMatch(/#hardcoded-secrets$/);
    });

    it('never prints the secret in the report, SARIF, Code Quality or rdjson', () => {
        const written = writeOutputs(result, join(root, '.provenflow'));
        const report = readFileSync(written.report, 'utf8');
        for (const out of [report, formatFindings(result), JSON.stringify(webReport(result)), JSON.stringify(sarif(result)), JSON.stringify(codeQuality(result)), JSON.stringify(rdjson(result))]) {
            expect(out).toContain('ghp_********');
            expect(out).not.toContain(token.slice(4, 20));
        }
    });

    it('has its section in docs/code-model-checking.md', () => {
        const docs = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'code-model-checking.md'), 'utf8');
        const anchors = [...docs.matchAll(/^#+ (.*)$/gm)].map(m => m[1].toLowerCase().replace(/[^\w\- ]/g, '').replace(/ /g, '-'));
        expect(anchors).toContain('hardcoded-secrets');
    });
});
