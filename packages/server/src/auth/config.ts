/**
 * The configuration of a team server: OpenID Connect sign-in, roles, and what the server may do.
 * It comes from a JSON file (PROVENFLOW_SERVER_CONFIG, or `pflow serve --server-config`) and from
 * environment variables, which take precedence over the file:
 *
 *   PROVENFLOW_OIDC_ISSUER, PROVENFLOW_OIDC_CLIENT_ID, PROVENFLOW_OIDC_CLIENT_SECRET,
 *   PROVENFLOW_OIDC_REDIRECT_URL, PROVENFLOW_OIDC_SCOPES, PROVENFLOW_OIDC_ALLOWED_DOMAINS,
 *   PROVENFLOW_OIDC_ROLE_CLAIM, PROVENFLOW_ROLE_ADMIN, PROVENFLOW_ROLE_EDITOR, PROVENFLOW_ROLE_VIEWER,
 *   PROVENFLOW_DEFAULT_ROLE, PROVENFLOW_SESSION_SECRET, PROVENFLOW_SESSION_HOURS,
 *   PROVENFLOW_ALLOW_LOCAL_PATHS, PROVENFLOW_SETTINGS.
 *
 * Without an issuer, sign-in is off and the server is the single-user one.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isRole, ROLES, type Role, type RoleMapping } from './roles.js';

export interface AuthConfig extends RoleMapping {
    issuer: string;
    clientId: string;
    /** Absent for a public client (PKCE only). */
    clientSecret?: string;
    /** This server's callback, `https://<host>/auth/callback`, as registered with the identity provider. */
    redirectUrl: string;
    scopes: string[];
    /** Email domains allowed in (empty: any). */
    allowedDomains: string[];
    /** Signs the session cookies: at least 32 characters. */
    sessionSecret: string;
    sessionHours: number;
}

export interface ServerConfig {
    auth?: AuthConfig;
    /** With sign-in on: analyse folders of the server by path and write changes into them (off by default). */
    allowLocalPaths: boolean;
    /** The shared LLM settings (default PROVENFLOW_SETTINGS or ~/.config/provenflow/llm.json). */
    llmSettingsFile?: string;
    /** What the operator should know (a generated session secret). */
    warnings: string[];
}

type Json = Record<string, unknown>;

const DEFAULT_SCOPES = ['openid', 'email', 'profile'];
const MIN_SECRET = 32;

function list(value: unknown): string[] | undefined {
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
    if (typeof value === 'string') return value.split(/[\s,]+/).filter(Boolean);
    return undefined;
}

function text(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readFile(file: string): Json {
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
        return parsed as Json;
    } catch (error) {
        throw new Error(`Cannot read the server configuration ${file}: ${(error as Error).message}`);
    }
}

/** The `auth` section of the file with the environment variables over it. */
function authInput(file: Json, env: NodeJS.ProcessEnv): Json {
    const auth = (file['auth'] && typeof file['auth'] === 'object' ? file['auth'] : {}) as Json;
    const fileRoles = (auth['roles'] && typeof auth['roles'] === 'object' ? auth['roles'] : {}) as Json;
    const roles = Object.fromEntries(ROLES.map(role => [role, list(env[`PROVENFLOW_ROLE_${role.toUpperCase()}`]) ?? list(fileRoles[role])]));
    return {
        issuer: env['PROVENFLOW_OIDC_ISSUER'] ?? auth['issuer'],
        clientId: env['PROVENFLOW_OIDC_CLIENT_ID'] ?? auth['clientId'],
        clientSecret: env['PROVENFLOW_OIDC_CLIENT_SECRET'] ?? auth['clientSecret'],
        redirectUrl: env['PROVENFLOW_OIDC_REDIRECT_URL'] ?? auth['redirectUrl'],
        scopes: env['PROVENFLOW_OIDC_SCOPES'] ?? auth['scopes'],
        allowedDomains: env['PROVENFLOW_OIDC_ALLOWED_DOMAINS'] ?? auth['allowedDomains'],
        roleClaim: env['PROVENFLOW_OIDC_ROLE_CLAIM'] ?? auth['roleClaim'],
        defaultRole: env['PROVENFLOW_DEFAULT_ROLE'] ?? auth['defaultRole'],
        sessionSecret: env['PROVENFLOW_SESSION_SECRET'] ?? auth['sessionSecret'],
        sessionHours: env['PROVENFLOW_SESSION_HOURS'] ?? auth['sessionHours'],
        roles
    };
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

/** An http(s) address; plain http only for loopback (a local identity provider, tests). */
function secureUrl(value: unknown, name: string): string {
    const raw = text(value);
    if (!raw) throw new Error(`Sign-in needs ${name}.`);
    let url: URL;
    try {
        url = new URL(raw);
    } catch (error) {
        throw new Error(`${name} is not an address: ${raw}`, { cause: error });
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname))) throw new Error(`${name} must be an https address (http only on localhost): ${raw}`);
    return raw.replace(/\/+$/, '');
}

function sessionSecret(value: unknown, warnings: string[]): string {
    const secret = text(value);
    if (secret && secret.length < MIN_SECRET) throw new Error(`The session secret must be at least ${MIN_SECRET} characters.`);
    if (secret) return secret;
    warnings.push('No PROVENFLOW_SESSION_SECRET: a random one is used, so restarting the server signs everyone out.');
    return randomBytes(MIN_SECRET).toString('base64url');
}

function defaultRole(value: unknown): Role | 'none' {
    const role = text(value) ?? 'viewer';
    if (role !== 'none' && !isRole(role)) throw new Error(`The default role is viewer, editor, admin or none (not ${role}).`);
    return role;
}

function sessionHours(value: unknown): number {
    const hours = value === undefined || value === '' ? 8 : Number(value);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 30) throw new Error('The session lasts from a few minutes to 720 hours (PROVENFLOW_SESSION_HOURS).');
    return hours;
}

/** This server's callback: its public address followed by auth/callback. */
function redirectUrl(value: unknown): string {
    const url = secureUrl(value, 'the redirect URL (PROVENFLOW_OIDC_REDIRECT_URL)');
    if (!new URL(url).pathname.endsWith('/auth/callback')) throw new Error(`The redirect URL is the server's address followed by /auth/callback (not ${url}).`);
    return url;
}

function authConfig(input: Json, warnings: string[]): AuthConfig {
    const clientId = text(input['clientId']);
    if (!clientId) throw new Error('Sign-in needs the client id (PROVENFLOW_OIDC_CLIENT_ID).');
    const scopes = list(input['scopes']) ?? DEFAULT_SCOPES;
    return {
        issuer: secureUrl(input['issuer'], 'the issuer (PROVENFLOW_OIDC_ISSUER)'),
        clientId,
        clientSecret: text(input['clientSecret']),
        redirectUrl: redirectUrl(input['redirectUrl']),
        scopes: scopes.includes('openid') ? scopes : ['openid', ...scopes],
        allowedDomains: (list(input['allowedDomains']) ?? []).map(d => d.toLowerCase().replace(/^@/, '')),
        roleClaim: text(input['roleClaim']) ?? 'groups',
        roles: Object.fromEntries(Object.entries(input['roles'] as Json).filter(([, values]) => values)) as AuthConfig['roles'],
        defaultRole: defaultRole(input['defaultRole']),
        sessionSecret: sessionSecret(input['sessionSecret'], warnings),
        sessionHours: sessionHours(input['sessionHours'])
    };
}

/** The server configuration: sign-in when an issuer is given, by the file or the environment. */
export function loadServerConfig(env: NodeJS.ProcessEnv = process.env, file = env['PROVENFLOW_SERVER_CONFIG']): ServerConfig {
    const json = file ? readFile(file) : {};
    const input = authInput(json, env);
    const warnings: string[] = [];
    const auth = text(input['issuer']) ? authConfig(input, warnings) : undefined;
    const paths = env['PROVENFLOW_ALLOW_LOCAL_PATHS'] ?? json['allowLocalPaths'];
    return { auth, allowLocalPaths: paths === true || paths === '1' || paths === 'true', llmSettingsFile: env['PROVENFLOW_SETTINGS'] ?? text(json['llmSettingsFile']), warnings };
}

export function isLoopback(host: string): boolean {
    return ['127.0.0.1', 'localhost', '::1'].includes(host);
}
