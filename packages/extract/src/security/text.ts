/**
 * Helpers shared by ProvenFlow's own security checks: line numbers of matches, the masking of
 * secrets (a finding never carries a whole secret), placeholders that are not secrets, Shannon
 * entropy, and names that hold secrets.
 */
import type { Finding, Severity } from '../models.js';
import { isTestFile } from '../scan.js';

/** The 1-based line of each offset of a text. */
export function lineIndex(text: string): (offset: number) => number {
    const starts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    return offset => {
        let low = 0;
        let high = starts.length - 1;
        while (low < high) {
            const mid = (low + high + 1) >> 1;
            if (starts[mid] <= offset) low = mid;
            else high = mid - 1;
        }
        return low + 1;
    };
}

/** A secret as it may be shown: its first characters (a known prefix such as ghp_ or AKIA) and stars. */
export function maskSecret(secret: string): string {
    const shown = secret.length >= 16 ? 4 : secret.length >= 10 ? 2 : 0;
    return `${secret.slice(0, shown)}********`;
}

/** Shannon entropy in bits per character. */
export function entropy(value: string): number {
    const counts = new Map<string, number>();
    for (const c of value) counts.set(c, (counts.get(c) ?? 0) + 1);
    let bits = 0;
    for (const n of counts.values()) bits -= (n / value.length) * Math.log2(n / value.length);
    return bits;
}

const PLACEHOLDER_WORDS = /example|sample|changeme|change[_-]me|placeholder|your[_-]?(?:own|key|token|secret|password|api)|dummy|fake|redacted|replace|insert|todo|test|mock|xxxx|\*\*\*|\.\.\.|password|secret|lorem/i;
const TEMPLATE = /\$\{|\{\{|%\(|#\{|^\$[A-Za-z_]|^<.*>$|^\[.*\]$|^%[A-Z_]+%$/;

/** Whether a value holds a run of `length` consecutive characters (abcdef, 123456): typed, not generated. */
function hasRun(value: string, length: number): boolean {
    let run = 1;
    for (let i = 1; i < value.length; i++) {
        run = value.charCodeAt(i) - value.charCodeAt(i - 1) === 1 ? run + 1 : 1;
        if (run >= length) return true;
    }
    return false;
}

/** Values that stand for a secret without being one: "changeme", "xxx", "<token>", "${VAR}", the AWS documentation keys. */
export function isPlaceholder(value: string): boolean {
    if (TEMPLATE.test(value) || PLACEHOLDER_WORDS.test(value)) return true;
    if (/^(.)\1*$/.test(value.replace(/[-_.]/g, '')) || hasRun(value.toLowerCase(), 6)) return true;
    // An environment variable's or a constant's name, not its value.
    return /^[A-Z][A-Z0-9_]*$/.test(value) && value.includes('_');
}

const SECRET_WORDS = new Set(['password', 'passwd', 'pwd', 'secret', 'token', 'apikey', 'credential', 'credentials', 'passphrase']);
const SECRET_PAIRS = new Set(['apikey', 'privatekey', 'accesskey', 'secretkey', 'authkey', 'signingkey', 'encryptionkey', 'masterkey', 'clientsecret', 'secretaccesskey']);

/** The words of an identifier: camelCase, snake_case, kebab-case and dotted names split and lower-cased. */
function words(name: string): string[] {
    return name
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean)
        .map(w => w.toLowerCase());
}

/** Whether a name holds a secret: it ends with password, secret, token, api key, private key... */
export function isSecretName(name: string): boolean {
    const w = words(name);
    const last = w[w.length - 1] ?? '';
    const pair = w.slice(-2).join('');
    const triple = w.slice(-3).join('');
    return SECRET_WORDS.has(last) || SECRET_PAIRS.has(pair) || SECRET_PAIRS.has(triple);
}

/** Test code and fixtures: secrets there are usually fakes, so they are reported as notes. */
export function isTestOrFixture(file: string): boolean {
    return isTestFile(file) || /(^|\/)(fixtures?|__fixtures__|testdata|test-data|mocks?|__mocks__)\//i.test(file);
}

export interface SecurityFinding {
    rule: string;
    severity: Severity;
    subject: string;
    message: string;
    fix: string;
    file: string;
    line: number;
}

export function securityFinding(f: SecurityFinding): Finding {
    return { rule: f.rule, category: 'security', severity: f.severity, subject: f.subject, message: f.message, fix: f.fix, loc: { file: f.file, line: f.line }, source: 'analysis' };
}
