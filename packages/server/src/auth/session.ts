/**
 * Sessions of a team server: a signed token (HS256 JWT, jose) in an httpOnly, SameSite=Lax cookie,
 * Secure when the server's address is https. Signing out revokes the token until it expires. The
 * sign-in in progress (state, nonce, PKCE verifier) is a second signed cookie, for ten minutes.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { CookieOptions } from 'express';
import { jwtVerify, SignJWT } from 'jose';
import type { AuthConfig } from './config.js';
import { isRole, type Role } from './roles.js';
import { randomToken } from './oidc.js';

export const SESSION_COOKIE = 'pflow_session';
export const FLOW_COOKIE = 'pflow_signin';

export interface SessionUser {
    sub: string;
    name?: string;
    email?: string;
    role: Role;
    /** Sent back in the x-csrf-token header of state-changing requests. */
    csrf: string;
}

export interface SignInFlow {
    state: string;
    nonce: string;
    verifier: string;
    returnTo: string;
}

export interface Sessions {
    issue(user: Omit<SessionUser, 'csrf'>): Promise<string>;
    read(token: string | undefined): Promise<SessionUser | undefined>;
    revoke(token: string | undefined): Promise<void>;
    signFlow(flow: SignInFlow): Promise<string>;
    readFlow(token: string | undefined): Promise<SignInFlow | undefined>;
}

const ISSUER = 'provenflow';
const SESSION_AUDIENCE = 'provenflow-session';
const FLOW_AUDIENCE = 'provenflow-signin';
export const FLOW_MINUTES = 10;

async function verified(key: Uint8Array, token: string | undefined, audience: string) {
    if (!token) return undefined;
    try {
        return (await jwtVerify(token, key, { algorithms: ['HS256'], issuer: ISSUER, audience })).payload;
    } catch {
        return undefined;
    }
}

function sign(key: Uint8Array, claims: Record<string, unknown>, audience: string, expires: string): Promise<string> {
    return new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuer(ISSUER).setAudience(audience).setIssuedAt().setExpirationTime(expires).sign(key);
}

const optional = (value: unknown) => (typeof value === 'string' ? value : undefined);

export function sessions(config: AuthConfig): Sessions {
    // The secret, hashed to the 256-bit key HS256 expects.
    const key = createHash('sha256').update(config.sessionSecret).digest();
    /** Signed-out tokens (jti) and when they expire anyway. */
    const revoked = new Map<string, number>();
    const issue = (user: Omit<SessionUser, 'csrf'>) => sign(key, { ...user, csrf: randomToken(), jti: randomUUID() }, SESSION_AUDIENCE, `${config.sessionHours}h`);
    const read = async (token: string | undefined): Promise<SessionUser | undefined> => {
        const claims = await verified(key, token, SESSION_AUDIENCE);
        if (!claims?.sub || !isRole(claims['role']) || typeof claims['csrf'] !== 'string' || revoked.has(String(claims.jti))) return undefined;
        return { sub: claims.sub, name: optional(claims['name']), email: optional(claims['email']), role: claims['role'], csrf: claims['csrf'] };
    };
    const revoke = async (token: string | undefined) => {
        const claims = await verified(key, token, SESSION_AUDIENCE);
        const now = Date.now() / 1000;
        for (const [jti, exp] of revoked) if (exp < now) revoked.delete(jti);
        if (claims?.jti && claims.exp) revoked.set(claims.jti, claims.exp);
    };
    const signFlow = (flow: SignInFlow) => sign(key, { ...flow }, FLOW_AUDIENCE, `${FLOW_MINUTES}m`);
    const readFlow = async (token: string | undefined): Promise<SignInFlow | undefined> => {
        const claims = await verified(key, token, FLOW_AUDIENCE);
        const fields = ['state', 'nonce', 'verifier', 'returnTo'] as const;
        if (!claims || fields.some(f => typeof claims[f] !== 'string')) return undefined;
        return Object.fromEntries(fields.map(f => [f, claims[f]])) as unknown as SignInFlow;
    };
    return { issue, read, revoke, signFlow, readFlow };
}

/** The cookies of a request, by name. */
export function cookiesOf(header: string | undefined): Map<string, string> {
    const cookies = new Map<string, string>();
    for (const part of (header ?? '').split(';')) {
        const at = part.indexOf('=');
        if (at <= 0) continue;
        try {
            cookies.set(part.slice(0, at).trim(), decodeURIComponent(part.slice(at + 1).trim()));
        } catch {
            // A malformed cookie is ignored.
        }
    }
    return cookies;
}

/** The server's path behind its public address: `/` for https://host/auth/callback, `/pf/` for https://host/pf/auth/callback. */
export function basePath(config: AuthConfig): string {
    return new URL('../', config.redirectUrl).pathname;
}

export function cookieOptions(config: AuthConfig): CookieOptions {
    return { httpOnly: true, sameSite: 'lax', secure: config.redirectUrl.startsWith('https:'), path: basePath(config) };
}
