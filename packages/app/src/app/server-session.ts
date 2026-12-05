import { computed, Injectable, signal } from '@angular/core';

/** The roles of a team server (docs/desktop.md, "Hosting the editor for a team"). */
export type Role = 'viewer' | 'editor' | 'admin';

export interface SessionInfo {
    /** False on a single-user server (loopback, the desktop application, an IDE tab). */
    auth: boolean;
    user?: { name?: string; email?: string };
    role?: Role;
    /** Sent in the x-csrf-token header of the requests that change something. */
    csrf?: string;
}

/** Where the editor is, and how it goes elsewhere (window.location; replaced in tests). */
export interface PageLocation {
    pathname: string;
    search: string;
    assign(url: string): void;
}

const RANK: Record<Role, number> = { viewer: 1, editor: 2, admin: 3 };
const SIGN_IN_KEY = 'provenflow.sign-in';
/** A second sign-in this soon after the first means the session cookie did not hold: stop there. */
const RETRY_MS = 15_000;
const SAFE_METHODS = ['GET', 'HEAD'];

function urlOf(input: RequestInfo | URL): string {
    if (typeof input === 'string') return input;
    return input instanceof URL ? input.href : input.url;
}

/**
 * The signed-in user of a team server. It wraps the editor's requests to the server: those that
 * change something carry the session's CSRF token, and a 401 (signed out, or the session expired)
 * goes to the server's sign-in page. The server enforces the roles; the editor only hides what the
 * role cannot use. On a single-user server it does nothing.
 */
@Injectable({ providedIn: 'root' })
export class ServerSession {
    readonly info = signal<SessionInfo>({ auth: false });
    readonly error = signal<string | null>(null);
    /** Runs analyses and checks and applies edits: everyone on a single-user server. */
    readonly canRun = computed(() => this.allows('editor'));
    readonly isAdmin = computed(() => this.allows('admin'));
    readonly who = computed(() => {
        const info = this.info();
        return info.auth ? (info.user?.name ?? info.user?.email ?? 'Signed in') : '';
    });
    page: PageLocation = window.location;
    storage: Storage = window.sessionStorage;
    private original?: typeof fetch;

    /** Wraps `target.fetch` (once). */
    install(target: { fetch: typeof fetch } = window): void {
        if (this.original) return;
        const original = target.fetch.bind(target);
        this.original = original;
        target.fetch = (input, init) => this.send(original, input, init);
    }

    /** Asks the server who is signed in (a 401 goes to the sign-in page). */
    async refresh(): Promise<void> {
        try {
            const res = await fetch('api/session');
            if (!res.ok) return;
            this.info.set((await res.json()) as SessionInfo);
            this.storage.removeItem(SIGN_IN_KEY);
        } catch {
            // An older server, or none: no sign-in.
        }
    }

    signIn(): void {
        const last = Number(this.storage.getItem(SIGN_IN_KEY) ?? 0);
        if (Date.now() - last < RETRY_MS) {
            this.error.set('Signing in did not hold (is the session cookie blocked, or the server not on https?). Reload to try again.');
            return;
        }
        this.storage.setItem(SIGN_IN_KEY, String(Date.now()));
        this.page.assign(`auth/login?returnTo=${encodeURIComponent(this.page.pathname + this.page.search)}`);
    }

    async signOut(): Promise<void> {
        const res = await fetch('auth/logout', { method: 'POST' });
        const body = (await res.json().catch(() => ({}))) as { redirect?: string };
        this.info.set({ auth: false });
        this.page.assign(body.redirect ?? './');
    }

    private allows(least: Role): boolean {
        const info = this.info();
        return !info.auth || (!!info.role && RANK[info.role] >= RANK[least]);
    }

    private async send(original: typeof fetch, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        const url = urlOf(input);
        if (!/^(\.\/)?(api|auth)\//.test(url)) return original(input, init);
        const res = await original(input, this.withToken(init));
        if (res.status === 401 && !url.includes('auth/')) this.signIn();
        return res;
    }

    private withToken(init: RequestInit | undefined): RequestInit | undefined {
        const csrf = this.info().csrf;
        if (!csrf || SAFE_METHODS.includes((init?.method ?? 'GET').toUpperCase())) return init;
        const headers = new Headers(init?.headers);
        headers.set('x-csrf-token', csrf);
        return { ...init, headers };
    }
}
