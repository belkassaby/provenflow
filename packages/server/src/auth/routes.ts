/**
 * Sign-in for a team server:
 *
 * GET  /auth/login?returnTo=/path  starts the sign-in at the identity provider
 * GET  /auth/callback              where the provider sends the user back: the code is exchanged,
 *                                  the ID token checked, the role mapped and the session cookie set
 * POST /auth/logout                ends the session ({ redirect }: the provider's sign-out, or the editor)
 * GET  /api/session                who is signed in: { auth: false } on a single-user server, else
 *                                  { auth: true, user, role, csrf }
 *
 * Every /api request needs a session and the role ROUTE_ROLES gives its route. State-changing
 * requests (not GET or HEAD) also need the server's own Origin and the session's x-csrf-token.
 */
import { timingSafeEqual } from 'node:crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import type { JWTPayload } from 'jose';
import { HttpError, route } from '../context.js';
import type { AuthConfig } from './config.js';
import { authorizationUrl, checkDomain, endSessionUrl, exchangeCode, oidcClient, pkce, randomToken, verifyIdToken, type OidcClient } from './oidc.js';
import { atLeast, requiredRole, roleFromClaims } from './roles.js';
import { basePath, cookieOptions, cookiesOf, FLOW_COOKIE, FLOW_MINUTES, SESSION_COOKIE, sessions as sessionStore, type SessionUser, type Sessions } from './session.js';

interface Auth {
    config: AuthConfig;
    client: OidcClient;
    sessions: Sessions;
    /** The server's public origin (of the redirect URL): the only Origin of state-changing requests. */
    origin: string;
}

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/** The signed-in user of a request that passed the guard. */
export function userOf(res: Response): SessionUser | undefined {
    return res.locals['user'] as SessionUser | undefined;
}

/**
 * GET /api/session, on every server: the editor asks it whether to show the user. With sign-in on,
 * the guard has set the user (or answered 401); without it, there is none.
 */
export function registerSessionRoute(app: Express): void {
    app.get('/api/session', (_req: Request, res: Response) => {
        const user = userOf(res);
        if (!user) {
            res.json({ auth: false });
            return;
        }
        res.json({ auth: true, user: { name: user.name, email: user.email }, role: user.role, csrf: user.csrf });
    });
}

/** The sign-in routes and the guard in front of /api. Install before the routes. */
export function installAuth(app: Express, config: AuthConfig): void {
    const auth: Auth = { config, client: oidcClient(config), sessions: sessionStore(config), origin: new URL(config.redirectUrl).origin };
    app.get('/auth/login', signInPage((req, res) => login(auth, req, res)));
    app.get('/auth/callback', signInPage((req, res) => callback(auth, req, res)));
    app.post('/auth/logout', route((req, res) => logout(auth, req, res)));
    app.use('/api', (req: Request, res: Response, next: NextFunction) => {
        guard(auth, req, res).then(() => next(), next);
    });
}

/** Errors of the sign-in pages as text, with the way back in. */
function signInPage(handler: (req: Request, res: Response) => Promise<void>) {
    return (req: Request, res: Response) => {
        handler(req, res).catch((error: unknown) => {
            const status = error instanceof HttpError ? error.status : 502;
            res.status(status).type('text/plain').send(`Sign-in failed: ${(error as Error).message}\n\nTry again: auth/login`);
        });
    };
}

/** A path of this server to come back to; anything else (another site) goes to the editor. */
function returnPath(value: unknown, base: string): string {
    return typeof value === 'string' && value.startsWith(base) && !/^\/[/\\]/.test(value) && !value.includes('\\') ? value : base;
}

async function login(auth: Auth, req: Request, res: Response): Promise<void> {
    const provider = await auth.client.provider();
    const { verifier, challenge } = pkce();
    const flow = { state: randomToken(), nonce: randomToken(), verifier, returnTo: returnPath(req.query['returnTo'], basePath(auth.config)) };
    res.cookie(FLOW_COOKIE, await auth.sessions.signFlow(flow), { ...cookieOptions(auth.config), maxAge: FLOW_MINUTES * 60_000 });
    res.redirect(authorizationUrl(provider, auth.config, { ...flow, challenge }));
}

/** The session's user: an allowed domain and a role, else refused. */
function admit(claims: JWTPayload, config: AuthConfig): Omit<SessionUser, 'csrf'> {
    checkDomain(claims, config.allowedDomains);
    const role = roleFromClaims(claims, config);
    if (!role) throw new HttpError(403, 'Your account has no role on this server: ask its administrator.');
    const text = (name: string) => (typeof claims[name] === 'string' ? (claims[name] as string) : undefined);
    return { sub: claims.sub!, name: text('name') ?? text('preferred_username'), email: text('email'), role };
}

async function callback(auth: Auth, req: Request, res: Response): Promise<void> {
    const flow = await auth.sessions.readFlow(cookiesOf(req.headers.cookie).get(FLOW_COOKIE));
    res.clearCookie(FLOW_COOKIE, cookieOptions(auth.config));
    if (!flow) throw new HttpError(400, 'the sign-in expired or was started in another browser.');
    if (typeof req.query['error'] === 'string') throw new HttpError(401, `the identity provider answered ${req.query['error']}.`);
    const code = req.query['code'];
    if (typeof code !== 'string' || req.query['state'] !== flow.state) throw new HttpError(400, 'the answer does not match the sign-in (state).');
    const provider = await auth.client.provider();
    const claims = await verifyIdToken(provider, auth.config, await exchangeCode(provider, auth.config, code, flow.verifier), flow.nonce);
    const user = admit(claims, auth.config);
    res.cookie(SESSION_COOKIE, await auth.sessions.issue(user), { ...cookieOptions(auth.config), maxAge: auth.config.sessionHours * 3_600_000 });
    res.redirect(flow.returnTo);
}

async function logout(auth: Auth, req: Request, res: Response): Promise<void> {
    const token = cookiesOf(req.headers.cookie).get(SESSION_COOKIE);
    const user = await auth.sessions.read(token);
    if (user) checkCsrf(auth, req, user);
    await auth.sessions.revoke(token);
    res.clearCookie(SESSION_COOKIE, cookieOptions(auth.config));
    const back = new URL(basePath(auth.config), auth.origin).toString();
    const provider = await auth.client.provider().catch(() => undefined);
    res.json({ redirect: (provider && endSessionUrl(provider, auth.config, back)) ?? back });
}

function sameToken(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}

function requestOrigin(req: Request): string | undefined {
    const origin = req.get('origin');
    if (origin) return origin;
    const referer = req.get('referer');
    try {
        return referer ? new URL(referer).origin : undefined;
    } catch {
        return undefined;
    }
}

/** A state-changing request comes from the editor: this server's Origin and the session's token. */
function checkCsrf(auth: Auth, req: Request, user: SessionUser): void {
    if (requestOrigin(req) !== auth.origin) throw new HttpError(403, 'Cross-site request refused (Origin).', { code: 'csrf' });
    if (!sameToken(req.get('x-csrf-token') ?? '', user.csrf)) throw new HttpError(403, 'Missing or wrong x-csrf-token.', { code: 'csrf' });
}

async function guard(auth: Auth, req: Request, res: Response): Promise<void> {
    const user = await auth.sessions.read(cookiesOf(req.headers.cookie).get(SESSION_COOKIE));
    if (!user) throw new HttpError(401, 'Sign in first.', { login: 'auth/login' });
    const path = req.baseUrl + req.path;
    const least = requiredRole(req.method, path);
    if (!least) throw new HttpError(403, `No access rule for ${req.method} ${path}.`);
    if (!atLeast(user.role, least)) throw new HttpError(403, `This needs the ${least} role (you are ${user.role}).`, { code: 'role', role: least });
    if (!SAFE_METHODS.includes(req.method)) checkCsrf(auth, req, user);
    res.locals['user'] = user;
}
