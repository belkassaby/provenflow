/**
 * What the bug checks of each language share (bugs-typescript.ts, bugs-python.ts): the bug found,
 * names that say a value is a secret or a password, regular expressions that backtrack
 * exponentially, and edits deleting whole lines.
 */

/** A bug found in a file: its rule, where, the code, and the edit that fixes it when the fix is mechanical. */
export interface Bug {
    rule: string;
    line: number;
    endLine?: number;
    code: string;
    /** Replaces text[start, end) with `replacement`. */
    edit?: TextEdit;
}

export interface TextEdit {
    start: number;
    end: number;
    replacement: string;
}

/** The first line of some code, shortened for a message. */
export function shorten(code: string): string {
    const line = code.split('\n')[0].trim();
    return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

/** The words of a name: camelCase, PascalCase and snake_case split, lower case. */
function wordsOf(name: string): string[] {
    return name
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

const PASSWORD_WORDS = new Set(['password', 'passwords', 'passwd', 'pwd', 'passphrase', 'credential', 'credentials']);
const SECRET_WORDS = new Set([...PASSWORD_WORDS, 'secret', 'token', 'nonce', 'salt', 'otp', 'csrf', 'xsrf', 'apikey', 'sessionid']);
const SECRET_PAIRS = /\b(api key|session id|private key|secret key|access key|reset code|verification code)\b/;

/** A name saying its value is a password. */
export function isPasswordName(name: string): boolean {
    return wordsOf(name).some(w => PASSWORD_WORDS.has(w));
}

/** A name saying its value is a secret: a password, token, nonce, salt, key or session id. */
export function isSecretName(name: string): boolean {
    const words = wordsOf(name);
    return words.some(w => SECRET_WORDS.has(w)) || SECRET_PAIRS.test(words.join(' '));
}

// ------------------------------------------------------------------ ReDoS

/** none, ? or {0,m}, {n,m}, + or {n,}, * or {0,}. */
type Quantifier = 'none' | 'optional' | 'bounded' | 'many' | 'any';
const unbounded = (q: Quantifier) => q === 'many' || q === 'any';
const optional = (q: Quantifier) => q === 'optional' || q === 'any';

/** A part of a regular expression: a group has alternatives, each a sequence of parts. */
interface RegexPart {
    quantifier: Quantifier;
    alternatives?: RegexPart[][];
}

interface Cursor {
    readonly s: string;
    i: number;
}

/**
 * Whether a regular expression repeats, without bound, a group that can split a run of text in many
 * ways: its only required part is itself repeated, (a+)+, (\w+\s?)*, or nothing in it is required,
 * (a*)*. The group then matches the same text in exponentially many ways, and a near-match makes
 * the engine try them all. A group with a second required part, (\d+\.)+ or (\w+\s+)*, is not
 * reported.
 */
export function nestedQuantifier(pattern: string): boolean {
    const cursor: Cursor = { s: pattern, i: 0 };
    const alternatives = parseAlternatives(cursor);
    return ambiguous(alternatives);
}

function parseAlternatives(c: Cursor): RegexPart[][] {
    const alternatives: RegexPart[][] = [[]];
    while (c.i < c.s.length && c.s[c.i] !== ')') {
        if (c.s[c.i] === '|') {
            c.i++;
            alternatives.push([]);
            continue;
        }
        const part = parsePart(c);
        part.quantifier = parseQuantifier(c);
        alternatives[alternatives.length - 1].push(part);
    }
    return alternatives;
}

function parsePart(c: Cursor): RegexPart {
    const ch = c.s[c.i];
    if (ch === '\\') c.i += 2;
    else if (ch === '[') c.i = classEnd(c.s, c.i);
    else if (ch === '(') {
        c.i++;
        const prefix = /^\?(?:<[=!]|[:=!>]|P?<[\w$]+>|[imsxu-]+:)?/.exec(c.s.slice(c.i));
        if (prefix) c.i += prefix[0].length;
        const alternatives = parseAlternatives(c);
        c.i++;
        return { quantifier: 'none', alternatives };
    } else c.i++;
    return { quantifier: 'none' };
}

function classEnd(s: string, from: number): number {
    let j = from + 1;
    if (s[j] === '^') j++;
    if (s[j] === ']') j++;
    while (j < s.length && s[j] !== ']') j += s[j] === '\\' ? 2 : 1;
    return j + 1;
}

function parseQuantifier(c: Cursor): Quantifier {
    const m = /^(?:([*+?])|\{(\d+)(,?)(\d*)\})[?+]?/.exec(c.s.slice(c.i));
    if (!m) return 'none';
    c.i += m[0].length;
    if (m[1]) return m[1] === '?' ? 'optional' : m[1] === '+' ? 'many' : 'any';
    if (m[3] && !m[4]) return m[2] === '0' ? 'any' : 'many';
    return m[2] === '0' ? 'optional' : 'bounded';
}

function ambiguous(alternatives: RegexPart[][]): boolean {
    return alternatives.some(sequence =>
        sequence.some(part => !!part.alternatives && ((unbounded(part.quantifier) && splitsRuns(part.alternatives)) || ambiguous(part.alternatives)))
    );
}

/** One sequence whose only required part is repeated, or with no required part and a repeated one. */
function splitsRuns(alternatives: RegexPart[][]): boolean {
    if (alternatives.length !== 1) return false;
    const [sequence] = alternatives;
    const required = sequence.filter(p => !optional(p.quantifier));
    if (required.length === 0) return sequence.some(p => unbounded(p.quantifier));
    return required.length === 1 && required[0].quantifier === 'many';
}

// ------------------------------------------------------------------ edits

/** The edit deleting lines first..last (1-based, whole lines with their line break). */
export function deleteLines(text: string, first: number, last: number): TextEdit | undefined {
    const lines = text.split('\n');
    if (first < 1 || last > lines.length || first > last) return undefined;
    const start = lines.slice(0, first - 1).reduce((n, l) => n + l.length + 1, 0);
    const end = Math.min(text.length, lines.slice(0, last).reduce((n, l) => n + l.length + 1, 0));
    return { start, end, replacement: '' };
}

/** Whether text[start, end) is alone on its lines (only blanks before it and after it). */
export function aloneOnLines(text: string, start: number, end: number): boolean {
    const before = text.slice(text.lastIndexOf('\n', start - 1) + 1, start);
    const lineEnd = text.indexOf('\n', end);
    const after = text.slice(end, lineEnd < 0 ? text.length : lineEnd);
    return before.trim() === '' && after.trim() === '';
}
