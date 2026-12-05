/**
 * The editor and its API: what the desktop application and `pflow serve` (the VS Code extension's
 * editor tabs) run. On loopback (the default) it serves the user's own machine: it reads folders by
 * path and keeps the LLM settings in the user's configuration folder, as `npm start` does. On another
 * address it serves a team, which needs OpenID Connect sign-in (ServerConfig.auth): then folders are
 * read by path only when the configuration allows it, and the LLM settings are the server's, changed
 * by admins.
 */
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cleanStaleWorkspaces } from '@provenflow/extract';
import { createApp } from './app.js';
import { isLoopback, type AuthConfig, type ServerConfig } from './auth/config.js';
import { LlmSettingsStore, SETTINGS_FILE } from './llm-settings.js';
import { configFromEnv } from './nuxmv-runner.js';
import { nurvExecutable } from './nurv-runner.js';

export interface EditorServer {
    /** The editor's address, ending with a slash. */
    url: string;
    close(): Promise<void>;
}

export interface EditorServerOptions {
    /** The built editor (packages/app/dist/app/browser). */
    staticDir: string;
    /** 0 (the default): a free port. */
    port?: number;
    /** 127.0.0.1 (the default). Any other address needs sign-in (`server.auth`) or `insecureNoAuth`. */
    host?: string;
    /** Sign-in, roles and what a team server may do (loadServerConfig). */
    server?: ServerConfig;
    /** Listen on another address without sign-in (anyone who reaches it can run analyses). */
    insecureNoAuth?: boolean;
}

/** What the server does on an address: sign-in, folders by path, and its LLM settings. */
export interface Serving {
    auth?: AuthConfig;
    allowLocalPaths: boolean;
    llmSettings: LlmSettingsStore;
}

const LOOPBACK = '127.0.0.1';

/**
 * The options of a server on `host`. Refuses an address other than loopback without sign-in, unless
 * `insecureNoAuth`. Folders by path: on loopback without sign-in, else only when the configuration says so.
 */
export async function servingOn(host: string, server: ServerConfig | undefined, insecureNoAuth = false): Promise<Serving> {
    const loopback = isLoopback(host);
    const auth = server?.auth;
    if (!loopback && !auth && !insecureNoAuth) throw new Error(`Refusing to listen on ${host} without sign-in: configure OpenID Connect (docs/desktop.md, "Hosting the editor for a team") or pass --insecure-no-auth.`);
    const allowLocalPaths = auth ? !!server?.allowLocalPaths : loopback;
    const llmSettings = new LlmSettingsStore(process.env, server?.llmSettingsFile ?? SETTINGS_FILE);
    if (allowLocalPaths || auth) await llmSettings.load();
    return { auth, allowLocalPaths, llmSettings };
}

export async function startEditorServer(options: EditorServerOptions): Promise<EditorServer> {
    if (!existsSync(options.staticDir)) throw new Error(`The editor is not built (${options.staticDir}): run npm run build first.`);
    const host = options.host ?? LOOPBACK;
    const serving = await servingOn(host, options.server, options.insecureNoAuth);
    const app = createApp({ runner: configFromEnv(), staticDir: options.staticDir, nurv: nurvExecutable(), ...serving });
    const server = await new Promise<Server>((resolve, reject) => {
        const s = app.listen(options.port ?? 0, host, () => resolve(s));
        s.once('error', reject);
    });
    // Copies left by analyses interrupted when a server stopped.
    cleanStaleWorkspaces();
    const { port } = server.address() as AddressInfo;
    return {
        url: `http://${host.includes(':') ? `[${host}]` : host}:${port}/`,
        close: () => new Promise(resolve => server.close(() => resolve()))
    };
}
