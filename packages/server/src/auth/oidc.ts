/**
 * OpenID Connect, authorization code flow with PKCE: discovery from the issuer's
 * /.well-known/openid-configuration, the code exchanged at the token endpoint, and the ID token's
 * signature (the issuer's JWKS), issuer, audience, expiry and nonce checked with jose.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { HttpError } from '../context.js';
import type { AuthConfig } from './config.js';

interface Discovery {
    issuer: string;
    authorization_endpoint: string;
    token_endpoint: string;
    jwks_uri: string;
    end_session_endpoint?: string;
    token_endpoint_auth_methods_supported?: string[];
}

export interface Provider {
    discovery: Discovery;
    keys: ReturnType<typeof createRemoteJWKSet>;
}

export interface OidcClient {
    config: AuthConfig;
    /** The provider's endpoints and keys, discovered once (again after a failure). */
    provider(): Promise<Provider>;
}

/** Asymmetric signatures only: never `none` or a secret shared with the client. */
const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];
const TIMEOUT_MS = 10_000;

const trimmed = (url: string) => url.replace(/\/+$/, '');

function endpoint(doc: Record<string, unknown>, name: keyof Discovery, optional = false): string | undefined {
    const value = doc[name];
    if (value === undefined && optional) return undefined;
    if (typeof value !== 'string' || !/^https?:\/\//.test(value)) throw new Error(`The identity provider's discovery document has no valid ${name}.`);
    return value;
}

async function discover(issuer: string): Promise<Provider> {
    const res = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`OpenID discovery at ${issuer} answered ${res.status}.`);
    const doc = (await res.json()) as Record<string, unknown>;
    if (typeof doc['issuer'] !== 'string' || trimmed(doc['issuer']) !== trimmed(issuer)) throw new Error(`The discovery document of ${issuer} names another issuer (${String(doc['issuer'])}).`);
    const discovery: Discovery = {
        issuer: doc['issuer'],
        authorization_endpoint: endpoint(doc, 'authorization_endpoint')!,
        token_endpoint: endpoint(doc, 'token_endpoint')!,
        jwks_uri: endpoint(doc, 'jwks_uri')!,
        end_session_endpoint: endpoint(doc, 'end_session_endpoint', true),
        token_endpoint_auth_methods_supported: Array.isArray(doc['token_endpoint_auth_methods_supported']) ? (doc['token_endpoint_auth_methods_supported'] as string[]) : undefined
    };
    return { discovery, keys: createRemoteJWKSet(new URL(discovery.jwks_uri), { timeoutDuration: TIMEOUT_MS }) };
}

export function oidcClient(config: AuthConfig): OidcClient {
    const cache = new Map<'provider', Promise<Provider>>();
    const provider = (): Promise<Provider> => {
        const known = cache.get('provider');
        if (known) return known;
        const found = discover(config.issuer);
        cache.set('provider', found);
        found.catch(() => cache.delete('provider'));
        return found;
    };
    return { config, provider };
}

export const randomToken = (): string => randomBytes(32).toString('base64url');

/** A PKCE verifier and its S256 challenge. */
export function pkce(): { verifier: string; challenge: string } {
    const verifier = randomToken();
    return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function authorizationUrl(provider: Provider, config: AuthConfig, flow: { state: string; nonce: string; challenge: string }): string {
    const url = new URL(provider.discovery.authorization_endpoint);
    const params = { response_type: 'code', client_id: config.clientId, redirect_uri: config.redirectUrl, scope: config.scopes.join(' '), state: flow.state, nonce: flow.nonce, code_challenge: flow.challenge, code_challenge_method: 'S256' };
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    return url.toString();
}

/** client_secret_basic unless the provider supports only client_secret_post; nothing for a public client. */
function clientAuth(provider: Provider, config: AuthConfig, body: URLSearchParams): Record<string, string> {
    if (!config.clientSecret) return {};
    const methods = provider.discovery.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    if (!methods.includes('client_secret_basic') && methods.includes('client_secret_post')) {
        body.set('client_secret', config.clientSecret);
        return {};
    }
    const basic = Buffer.from(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`).toString('base64');
    return { authorization: `Basic ${basic}` };
}

/** The ID token the token endpoint gives for the code. */
export async function exchangeCode(provider: Provider, config: AuthConfig, code: string, verifier: string): Promise<string> {
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: config.redirectUrl, code_verifier: verifier, client_id: config.clientId });
    const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...clientAuth(provider, config, body) };
    const res = await fetch(provider.discovery.token_endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const answer = (await res.json().catch(() => ({}))) as { id_token?: unknown; error?: unknown };
    if (!res.ok || typeof answer.id_token !== 'string') throw new HttpError(401, `The identity provider did not give an ID token (${typeof answer.error === 'string' ? answer.error : res.status}).`);
    return answer.id_token;
}

/** The ID token's claims, once its signature, issuer, audience, expiry and nonce are checked. */
export async function verifyIdToken(provider: Provider, config: AuthConfig, idToken: string, nonce: string): Promise<JWTPayload> {
    let payload: JWTPayload;
    try {
        ({ payload } = await jwtVerify(idToken, provider.keys, { issuer: provider.discovery.issuer, audience: config.clientId, algorithms: ALGORITHMS, clockTolerance: 60, requiredClaims: ['sub', 'exp', 'iat'] }));
    } catch (error) {
        throw new HttpError(401, `The ID token was refused: ${(error as Error).message}`);
    }
    if (payload['nonce'] !== nonce) throw new HttpError(401, 'The ID token was refused: its nonce does not match the sign-in.');
    if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload['azp'] !== config.clientId) throw new HttpError(401, 'The ID token was refused: it was issued to another client (azp).');
    return payload;
}

/**
 * Refuses an email outside the allowed domains, or one the provider does not say it verified: a signed
 * `email` only says what the account claims, `email_verified: true` that its owner controls the address.
 */
export function checkDomain(claims: JWTPayload, allowedDomains: string[]): void {
    if (allowedDomains.length === 0) return;
    const email = typeof claims['email'] === 'string' ? claims['email'].toLowerCase() : '';
    const domain = email.slice(email.lastIndexOf('@') + 1);
    if (!email.includes('@') || !allowedDomains.includes(domain)) throw new HttpError(403, `${email || 'This account'} is not in an allowed domain.`);
    if (claims['email_verified'] !== true) throw new HttpError(403, `${email} is not verified by the identity provider (email_verified), so its domain does not admit it: use group or role mapping for providers that do not send email_verified.`);
}

/** Where the provider signs the user out too, coming back to `back`; undefined when it does not say. */
export function endSessionUrl(provider: Provider, config: AuthConfig, back: string): string | undefined {
    const end = provider.discovery.end_session_endpoint;
    if (!end) return undefined;
    const url = new URL(end);
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('post_logout_redirect_uri', back);
    return url.toString();
}
