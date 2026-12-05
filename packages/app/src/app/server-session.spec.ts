import { ServerSession, type PageLocation } from './server-session';

describe('ServerSession (sign-in on a team server)', () => {
    let session: ServerSession;
    let visited: string[];
    let sent: Array<{ url: string; headers: Headers }>;
    let status: number;
    let target: { fetch: typeof fetch };

    beforeEach(() => {
        visited = [];
        sent = [];
        status = 200;
        session = new ServerSession();
        session.page = { pathname: '/pf/', search: '?x=1', assign: (url: string) => visited.push(url) } satisfies PageLocation;
        sessionStorage.clear();
        session.storage = sessionStorage;
        target = {
            fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
                sent.push({ url: String(input), headers: new Headers(init?.headers) });
                return new Response('{}', { status });
            }) as typeof fetch
        };
        session.install(target);
    });

    it('allows everything on a single-user server', () => {
        expect(session.canRun()).toBe(true);
        expect(session.isAdmin()).toBe(true);
        expect(session.who()).toBe('');
    });

    it('hides what the role cannot use', () => {
        session.info.set({ auth: true, role: 'viewer', user: { name: 'Ada' } });
        expect(session.canRun()).toBe(false);
        expect(session.who()).toBe('Ada');
        session.info.set({ auth: true, role: 'editor' });
        expect(session.canRun()).toBe(true);
        expect(session.isAdmin()).toBe(false);
    });

    it('sends the CSRF token with changes to the server only', async () => {
        session.info.set({ auth: true, role: 'editor', csrf: 't0k' });
        await target.fetch('api/verify', { method: 'POST', headers: { 'content-type': 'application/json' } });
        await target.fetch('api/health');
        await target.fetch('https://elsewhere.example/api/x', { method: 'POST' });
        expect(sent.map(s => s.headers.get('x-csrf-token'))).toEqual(['t0k', null, null]);
        expect(sent[0].headers.get('content-type')).toBe('application/json');
    });

    it('goes to the sign-in page on a 401, once', async () => {
        status = 401;
        await target.fetch('api/health');
        expect(visited).toEqual(['auth/login?returnTo=%2Fpf%2F%3Fx%3D1']);
        await target.fetch('api/health');
        expect(visited).toHaveLength(1);
        expect(session.error()).toMatch(/did not hold/);
    });
});
