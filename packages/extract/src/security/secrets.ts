/**
 * Hardcoded secrets (`hardcoded-secret`): tokens of a known format (AWS, GitHub, GitLab, Slack,
 * Stripe, Google, private keys in PEM blocks, signed JWTs, connection strings with a password) and
 * random-looking string literals assigned to names that hold secrets (password, secret, token,
 * api_key, private_key...). The secret itself is never put in a finding: only its first characters.
 */
import type { Finding, Severity } from '../models.js';
import { entropy, isPlaceholder, isSecretName, isTestOrFixture, lineIndex, maskSecret, securityFinding } from './text.js';

interface TokenFormat {
    label: string;
    pattern: RegExp;
    /** The group holding the secret (default: the whole match). */
    group?: number;
    /** Further checks of the secret (a JWT's header, a connection string's host). */
    valid?: (secret: string, match: RegExpExecArray) => boolean;
}

/** Passwords of local development databases (docker compose, CI service containers), and local hosts. */
const DEV_PASSWORDS = new Set(['postgres', 'root', 'admin', 'guest', 'pass', 'mysql', 'redis', 'user', 'rabbitmq', 'mongo', 'sa', 'dev', 'local']);
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)$/i;

// Assembled from parts so that the patterns do not match their own source.
const PEM_HEADER = ['-----BEGIN', '(?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----'].join(' ');

const FORMATS: TokenFormat[] = [
    { label: 'AWS access key id', pattern: /\b((?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16})\b/g, group: 1 },
    { label: 'AWS secret access key', pattern: /aws_?secret_?(?:access_?)?key["']?\s*[:=]\s*["']?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi, group: 1 },
    { label: 'GitHub token', pattern: /\b(gh[pousr]_[A-Za-z0-9]{36,255})\b/g, group: 1 },
    { label: 'GitHub fine-grained token', pattern: /\b(github_pat_[A-Za-z0-9_]{22,255})\b/g, group: 1 },
    { label: 'GitLab token', pattern: /\b(gl(?:pat|dt|rt|ptt|cbt|oas)-[A-Za-z0-9_-]{20,})/g, group: 1 },
    { label: 'Slack token', pattern: /\b(xox[abposr]-[A-Za-z0-9-]{10,})/g, group: 1 },
    { label: 'Slack webhook', pattern: /(https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,})/g, group: 1 },
    { label: 'Stripe live key', pattern: /\b((?:sk|rk)_live_[A-Za-z0-9]{20,})\b/g, group: 1 },
    { label: 'Anthropic API key', pattern: /\b(sk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{80,})/g, group: 1 },
    { label: 'OpenAI API key', pattern: /\b(sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,})/g, group: 1 },
    { label: 'npm token', pattern: /\b(npm_[A-Za-z0-9]{36})\b/g, group: 1 },
    { label: 'Google API key', pattern: /\b(AIza[0-9A-Za-z_-]{35})(?![0-9A-Za-z_-])/g, group: 1 },
    { label: 'private key', pattern: new RegExp(`${PEM_HEADER}((?:\\\\[nr]|["'+\\s])*[A-Za-z0-9+/=]{40,})`, 'g'), group: 1 },
    { label: 'JWT', pattern: /\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,})/g, group: 1, valid: signedJwt },
    {
        label: 'connection string password',
        pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver|s?ftp|smtps?|ldaps?):\/\/([^:/\s"'@]+):([^@\s"'/]+)@([^\s"'/:?,;)]+)/g,
        group: 2,
        valid: (password, m) => password !== m[1] && !DEV_PASSWORDS.has(password.toLowerCase()) && !LOCAL_HOST.test(m[3])
    }
];

/** A JWT whose header decodes to JSON naming an algorithm (unsigned tokens have no third part). */
function signedJwt(token: string): boolean {
    try {
        const header = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8')) as { alg?: unknown };
        return typeof header.alg === 'string' && header.alg.toLowerCase() !== 'none';
    } catch {
        return false;
    }
}

/** A secret of a known format: not a placeholder, and random enough after its prefix. */
function realToken(secret: string, label: string): boolean {
    if (label === 'private key' || label === 'JWT') return true;
    if (label === 'connection string password') return !isPlaceholder(secret);
    const body = secret.replace(/^(?:AKIA|ASIA|ABIA|ACCA|gh[pousr]_|github_pat_|gl[a-z]+-|xox[a-z]-|[sr]k_live_|sk-ant-[a-z]+\d{2}-|sk-[a-z]+-|npm_|AIza)/, '');
    return !isPlaceholder(secret) && entropy(body) >= 2.5;
}

interface Hit {
    label: string;
    secret: string;
    line: number;
    /** The name the secret is assigned to, for random-looking values. */
    name?: string;
}

function tokenHits(text: string, lineOf: (offset: number) => number): Hit[] {
    const hits: Hit[] = [];
    for (const format of FORMATS) {
        for (const m of text.matchAll(format.pattern)) {
            const secret = m[format.group ?? 0];
            if (!realToken(secret, format.label) || (format.valid && !format.valid(secret, m as RegExpExecArray))) continue;
            hits.push({ label: format.label, secret, line: lineOf(m.index ?? 0) });
        }
    }
    return hits;
}

// name = "value", name: 'value', "name": "value", name := "value", name => 'value' (with an optional type annotation).
const QUOTED_ASSIGNMENT = /([A-Za-z_][\w.-]*)["']?(?:\s*:\s*[A-Za-z_][\w.<>[\]| ]{0,40}?)?\s*(?::=|=>|[:=])\s*(["'`])([^"'`\s]{8,256})\2/g;
// NAME=value, name: value in .env, properties, ini and YAML files.
const BARE_ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*[:=]\s*([^\s"'#]{8,256})\s*(?:#.*)?$/gm;
const BARE_VALUES = /(^|\/)\.env(\.[\w-]+)?$|\.(properties|ini|cfg|conf|ya?ml|env|npmrc|pypirc)$/i;

/** A value that reads as random: long enough, varied, not words joined by separators. */
export function looksRandom(value: string): boolean {
    if (isPlaceholder(value) || /^(https?:|\.{0,2}\/|[\w-]+\.[a-z]{2,4}$)/i.test(value)) return false;
    const parts = value.split(/[^A-Za-z0-9]+/).filter(Boolean);
    // Words: lower case, or capitalised (CamelCase), joined by punctuation; or numbers. Each capital
    // starts a word, so the pattern cannot split a run of letters in more than one way (no ReDoS).
    if (parts.every(part => /^[A-Z]?[a-z]+(?:[A-Z][a-z]+)*$|^[A-Z]+$|^\d+$/.test(part))) return false;
    if (parts.every(part => /^[A-Za-z]+$|^\d+$/.test(part))) return value.length >= 20 && entropy(value) >= 4;
    const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(c => c.test(value)).length;
    return classes >= 2 && entropy(value) >= 3;
}

function assignmentHits(file: string, text: string, lineOf: (offset: number) => number): Hit[] {
    const patterns = BARE_VALUES.test(file) ? [QUOTED_ASSIGNMENT, BARE_ASSIGNMENT] : [QUOTED_ASSIGNMENT];
    const hits: Hit[] = [];
    for (const pattern of patterns) {
        for (const m of text.matchAll(pattern)) {
            const name = m[1].split('.').pop() ?? m[1];
            const value = m[m.length - 1];
            if (isSecretName(name) && looksRandom(value)) hits.push({ label: 'secret', secret: value, line: lineOf((m.index ?? 0) + m[0].lastIndexOf(value)), name });
        }
    }
    return hits;
}

const FIX = 'Remove it from the code: read it from the environment or a secret store (a vault, the CI\'s secrets) at run time, and rotate it now, as it stays in the repository\'s history.';

function hitFinding(file: string, hit: Hit, severity: Severity): Finding {
    const what = hit.name ? `A hardcoded secret is assigned to ${hit.name}` : `A ${hit.label} is written in the file`;
    return securityFinding({
        rule: 'hardcoded-secret',
        severity,
        subject: hit.name ?? hit.label,
        message: `${what} (${maskSecret(hit.secret)}): anyone who can read the repository can use it.${severity === 'info' ? ' The file is a test or a fixture: if the value is a real credential, it is just as exposed.' : ''}`,
        fix: FIX,
        file,
        line: hit.line
    });
}

/** Known token formats first, then random values assigned to secret names (one hit per line). */
function secretHits(file: string, text: string): Hit[] {
    const lineOf = lineIndex(text);
    const tokens = tokenHits(text, lineOf);
    const lines = new Set(tokens.map(h => h.line));
    const named = /(^|\/)(Dockerfile|Containerfile)[^/]*$/.test(file) ? [] : assignmentHits(file, text, lineOf).filter(h => !lines.has(h.line));
    return [...tokens, ...named].sort((a, b) => a.line - b.line);
}

/** The hardcoded secrets of one file: known token formats first, then random values assigned to secret names. */
export function secretFindings(file: string, text: string): Finding[] {
    const severity: Severity = isTestOrFixture(file) ? 'info' : 'error';
    return secretHits(file, text).map(hit => hitFinding(file, hit, severity));
}

/** The secret values `hardcoded-secret` would report in a text, tests and fixtures included: for code that must not pass them on. */
export function secretsIn(file: string, text: string): string[] {
    return [...new Set(secretHits(file, text).map(hit => hit.secret))];
}

const SOURCE_OR_CONFIG = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|py|java|kts?|groovy|gradle|scala|sc|c|h|cpp|cc|cxx|hpp|cs|go|rs|swift|rb|php|r|json|jsonc|ya?ml|toml|ini|cfg|conf|properties|env|xml|tf|tfvars|hcl|sh|bash|zsh|ps1|npmrc|pypirc|netrc|pem|key)$/i;
const SECRET_FILE_NAMES = /(^|\/)(\.env(\.[\w-]+)?|\.npmrc|\.pypirc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)|credentials|Dockerfile[^/]*|Containerfile)$/;
const NOT_SCANNED = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|Gemfile\.lock|Cargo\.lock|poetry\.lock|go\.sum|provenflow-baseline\.json)$|\.min\.js$|\.map$|\.sarif$/;

/** Files that may hold secrets: source code and configuration, not lockfiles or minified code. */
export function mayHoldSecrets(file: string): boolean {
    return !NOT_SCANNED.test(file) && (SOURCE_OR_CONFIG.test(file) || SECRET_FILE_NAMES.test(file));
}
