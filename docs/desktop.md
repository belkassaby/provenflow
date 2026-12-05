# ProvenFlow as a web application and as a desktop application

The same code base builds two ways:

| | Web | Desktop |
| --- | --- | --- |
| What runs | the Node.js server (`packages/server`), serving the editor (`packages/app`) to browsers | an Electron application (`packages/desktop`): the same server inside it, on a private loopback port, and the editor in its window |
| Build | `npm run build` (or `npm run build:web`) | `npm run build:desktop`; installers with `npm run dist:desktop` |
| Run | `npm start`, then open http://localhost:3000 | `npm run desktop`, or install and open ProvenFlow |
| Platforms | any machine with Node.js ≥ 20.19 | macOS (DMG, zip; Apple silicon and Intel), Windows (installer, zip; x64 and Arm), Linux (AppImage, deb, tar.gz) |
| Folders by path | only when the server is bound to localhost (`HOST`, `PROVENFLOW_EXTRACT_PATHS`), or a team server allows it ([below](#hosting-the-editor-for-a-team)) | always: the application analyses the user's own code |
| Users | one (loopback); a team with OpenID Connect sign-in and roles ([below](#hosting-the-editor-for-a-team)) | one |

Nothing in the editor or the server is specific to the desktop. The desktop application adds:

- **Native menus.** File, Edit, View, Verify, Window and Help, with the usual shortcuts. File → Open…
  takes a `.pflow` diagram or a C4 workspace (`.dsl`, `.c4.json`).
- **Native folder dialogs.** A **Browse…** button next to the folder fields of Import code base and
  C4 architecture → Map.
- **File associations.** A double-click on a `.pflow` or `.dsl` file opens it in ProvenFlow, and so
  does a file given on the command line. A second launch hands its files to the running window.
  Recent documents are kept by the system.
- **The shell's `PATH`.** The application takes it at start on macOS and Linux, so nuXmv, Python,
  Semgrep, CBMC and the other tools are found as in a terminal. `NUXMV_PATH` and the other variables
  work the same way.
- **The window.** Its size and place are kept between runs. Its frame, menus and system dialogs
  follow the editor's theme (the switch at the top right, or View → Toggle Dark Theme).

## How it is put together

```
packages/desktop/
├── src/main.ts          the application: one instance, the server, the window, files to open, IPC
├── src/server.ts        startEditorServer() from @provenflow/server on 127.0.0.1:<free port> (as pflow serve)
├── src/window.ts        a sandboxed window (no Node, context isolation) that stays on the local page;
│                        other links open in the browser
├── src/preload.cts      the bridge the editor sees as window.provenflowDesktop: menu commands,
│                        opened files, the folder picker. Nothing else of Node or Electron
├── src/menu.ts          the menus (plain data, tested without Electron)
├── src/files.ts  shell-path.ts  window-state.ts
├── scripts/stage.mjs    stages the application for packaging (below)
├── electron-builder.yml the targets for each platform
└── build/icon.svg, icon.png
```

On the editor side, `packages/app/src/app/desktop-bridge.ts` connects the menus and the opened
files to the editor's own actions. In a browser it does nothing.

**Packaging.** `scripts/stage.mjs` puts together, in `packages/desktop/stage/`:

- the compiled main process;
- the built editor;
- `@provenflow/language`, `extract` and `server`, each packed as npm would publish it (with their
  grammars, Semgrep rules, `python_facts.py` and `python_taint.py`) and installed with their production dependencies.

electron-builder then packages that folder without an asar archive, because the analysers run
Python on the extract package's files. There are no native modules, so every platform builds from
any other: on a Mac, `npm run dist:linux -w @provenflow/desktop` builds the AppImage, and the
Windows zip builds too. The Windows installer is best built on Windows, which CI does.

## Building

```sh
npm ci
node node_modules/electron/install.js   # Electron's binary (npm ci does not fetch it)
npm run desktop                         # build, and run from the repository
npm run dist:desktop                    # installers for this platform, in packages/desktop/release/
npm run dist:mac -w @provenflow/desktop     # or dist:win, dist:linux (after npm run build:desktop)
npm run pack -w @provenflow/desktop         # the unpacked application only (quick check)
```

**CI.** `.github/workflows/desktop.yml` packages the application on macOS, Windows and Linux for
pull requests that touch it. On a version tag (`v*`) or a manual run, it builds the installers and
keeps them as artifacts.

**Signing.** The builds are unsigned: macOS asks before opening one the first time (Control-click →
Open), and Windows SmartScreen warns. To sign:

- remove `identity: null` from `electron-builder.yml`;
- give electron-builder a certificate (`CSC_LINK`, `CSC_KEY_PASSWORD`);
- on macOS, also give the notarisation credentials (`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`,
  `APPLE_TEAM_ID`), as secrets in CI.

## Settings and data

- **LLM keys and models** (Help → LLM settings, or ProvenFlow → Settings… on macOS) are kept where the
  web server keeps them: `~/.config/provenflow/llm.json`, or `PROVENFLOW_SETTINGS`.
- **The editor's own state** (open documents, the last report, the C4 workspace) is in the
  application's storage.
- **The window's size and place, and the theme last chosen,** are in `window-state.json` in the user
  data folder:
  - macOS: `~/Library/Application Support/ProvenFlow`
  - Windows: `%APPDATA%\ProvenFlow`
  - Linux: `~/.config/ProvenFlow`

## Hosting the editor for a team

By default the server serves one user on their own machine: it listens on loopback, reads folders
by path, and keeps the LLM settings in the user's configuration folder. Nothing below changes that.
To host the editor for a team, configure OpenID Connect sign-in. The server then:

- signs users in with the organisation's identity provider (authorization code flow with PKCE;
  the ID token's signature, issuer, audience, expiry and nonce are checked against the provider's
  JWKS, with [jose](https://github.com/panva/jose));
- keeps the session in a signed cookie (httpOnly, `SameSite=Lax`, `Secure` when the server's address
  is https), and refuses requests that change something unless they carry the server's own `Origin`
  and the session's `x-csrf-token` (the editor sends both);
- gives each user a role from a claim of the ID token, and checks it on every `/api` route;
- reads folders by path and writes changes into them only if `allowLocalPaths` is set (off by
  default: users upload a folder instead, and download the changes);
- keeps one set of LLM settings for the whole server, which only admins change. Others see whether
  a provider is configured, not its key.

The server still refuses to listen on any address other than loopback unless sign-in is configured
(or `--insecure-no-auth`, `PROVENFLOW_INSECURE_NO_AUTH=1`, for a network you trust completely).

### Roles

| Role | May |
| --- | --- |
| `viewer` | open diagrams, models, code base reports and C4 views; watch a live link |
| `editor` | also run checks and analyses (nuXmv, NuRV, `/api/extract`, fixes, C4 discovery), apply edits and save C4 models, drive a live link |
| `admin` | also change and test the shared LLM settings |

Each `/api` route has a minimum role in `ROUTE_ROLES` (`packages/server/src/auth/roles.ts`). A
route without an entry is refused, and a test fails when a new route has none. The editor hides
the actions the role cannot use (Check, Import code base); the server enforces them either way.

The role comes from a claim (`roleClaim`, default `groups`; a dotted path such as
`realm_access.roles` works for nested claims): the highest role whose values the claim contains,
otherwise `defaultRole` (`viewer` by default; `none` keeps out anyone without a mapped group).

### Configuration

Environment variables, or a JSON file given with `--server-config` or `PROVENFLOW_SERVER_CONFIG`.
The variables take precedence over the file.

| Variable | File key | Default | Meaning |
| --- | --- | --- | --- |
| `PROVENFLOW_OIDC_ISSUER` | `auth.issuer` | none: sign-in off | the issuer URL; the server reads `<issuer>/.well-known/openid-configuration` |
| `PROVENFLOW_OIDC_CLIENT_ID` | `auth.clientId` | required | the client (application) id registered with the provider |
| `PROVENFLOW_OIDC_CLIENT_SECRET` | `auth.clientSecret` | none: public client | sent with client_secret_basic, or client_secret_post when the provider supports only that |
| `PROVENFLOW_OIDC_REDIRECT_URL` | `auth.redirectUrl` | required | this server's public address followed by `/auth/callback`, as registered with the provider |
| `PROVENFLOW_OIDC_SCOPES` | `auth.scopes` | `openid email profile` | scopes asked for (space- or comma-separated) |
| `PROVENFLOW_OIDC_ALLOWED_DOMAINS` | `auth.allowedDomains` | any | email domains allowed in; the provider must send `email_verified: true` for the address (otherwise use group or role mapping) |
| `PROVENFLOW_OIDC_ROLE_CLAIM` | `auth.roleClaim` | `groups` | the claim the roles come from |
| `PROVENFLOW_ROLE_ADMIN`, `_EDITOR`, `_VIEWER` | `auth.roles.admin`, `.editor`, `.viewer` | none | claim values (group ids or names, app roles) that give each role |
| `PROVENFLOW_DEFAULT_ROLE` | `auth.defaultRole` | `viewer` | the role of signed-in users with none of those values; `none` refuses them |
| `PROVENFLOW_SESSION_SECRET` | `auth.sessionSecret` | random at start | signs the session cookies; at least 32 characters. Without it, a restart signs everyone out |
| `PROVENFLOW_SESSION_HOURS` | `auth.sessionHours` | `8` | how long a session lasts |
| `PROVENFLOW_ALLOW_LOCAL_PATHS` | `allowLocalPaths` | off | analyse folders of the server by path, and write changes into them |
| `PROVENFLOW_SETTINGS` | `llmSettingsFile` | `~/.config/provenflow/llm.json` | the shared LLM settings, when an admin chooses to remember them |

Keep the client secret and the session secret in the environment (or a secret store) rather than in
the file. A file looks like this:

```json
{
  "auth": {
    "issuer": "https://login.microsoftonline.com/<tenant-id>/v2.0",
    "clientId": "<application-id>",
    "redirectUrl": "https://provenflow.example.com/auth/callback",
    "allowedDomains": ["example.com"],
    "roleClaim": "groups",
    "roles": { "admin": ["<admins-group-id>"], "editor": ["<developers-group-id>"] },
    "defaultRole": "viewer"
  },
  "allowLocalPaths": false
}
```

Then start the server on all interfaces, behind the proxy:

```sh
export PROVENFLOW_OIDC_CLIENT_SECRET=... PROVENFLOW_SESSION_SECRET=$(openssl rand -base64 48)
pflow serve --host 0.0.0.0 --port 3000 --server-config provenflow-server.json
# or: HOST=0.0.0.0 PORT=3000 PROVENFLOW_SERVER_CONFIG=provenflow-server.json npm start
```

`GET /auth/login` starts the sign-in (the editor goes there on a 401), `/auth/callback` finishes it,
and `POST /auth/logout` ends the session, then sends the browser to the provider's sign-out page
when the provider has one (register the server's address as a post-logout redirect URI).
`GET /api/session` tells the editor who is signed in; the top bar shows the user, the role and
**Sign out**.

### Identity providers

Register a web application with the redirect URI `https://<server>/auth/callback`, then:

- **Microsoft Entra ID.** Issuer `https://login.microsoftonline.com/<tenant-id>/v2.0`. For groups,
  add the groups claim to the ID token (Token configuration → Add groups claim) and map group object
  ids; or define app roles and set `roleClaim` to `roles`. Its ID tokens carry no `email_verified`,
  so `allowedDomains` admits no one: the tenant in the issuer already limits who signs in, and roles
  decide what they can do (set `defaultRole` to `none` to keep out users with no mapped group).
- **Okta.** Issuer `https://<org>.okta.com` (or a custom authorization server,
  `https://<org>.okta.com/oauth2/default`). Add a `groups` claim to the ID token with a filter, and
  ask for the `groups` scope if the claim needs it (`PROVENFLOW_OIDC_SCOPES="openid email profile groups"`).
- **Keycloak.** Issuer `https://<host>/realms/<realm>`. Realm roles are in `realm_access.roles`
  (set `roleClaim` to that), or add a group membership mapper for `groups`.
- **Google.** Issuer `https://accounts.google.com`. Google's ID tokens carry no groups: restrict
  sign-in with `allowedDomains` and give everyone the `defaultRole` (map individual admins with
  `roleClaim: "email"` and their addresses in `roles.admin`).

The role claim must be in the ID token: the server does not call the userinfo endpoint.

### Reverse proxy and HTTPS

Run the server behind a reverse proxy that terminates TLS (nginx, Caddy, Traefik, a cloud load
balancer), and give the https address in the redirect URL: the cookies are then `Secure`. A path
prefix works too (`https://tools.example.com/provenflow/auth/callback`): the cookies are scoped to
it and the editor uses relative addresses. The proxy should:

- pass the `Origin` header through unchanged (state-changing requests from any other origin are
  refused);
- not buffer `/api/extract` and `/api/live/*/stream`, which stream (`proxy_buffering off;` in nginx),
  and allow long requests: an analysis can take minutes;
- accept bodies of up to 64 MB for uploaded code bases (`client_max_body_size 64m;`).

The repository's `Dockerfile` builds such a server: a pinned Node.js base image, running as the
unprivileged `node` user, on port 3000, refusing to start without sign-in. nuXmv is licensed
separately and not in the image: mount it and set `NUXMV_PATH`.

```sh
docker build -t provenflow .
docker run -p 3000:3000 --env-file provenflow.env provenflow   # PROVENFLOW_OIDC_*, PROVENFLOW_SESSION_SECRET
```

### Limits

- **One server, one organisation.** Sessions are signed tokens; sign-outs are remembered in memory
  until the token expires, so a restart forgets them (change `PROVENFLOW_SESSION_SECRET` to end every
  session). Analyses in progress are kept in memory too: run one instance, not several behind a load
  balancer. There is no multi-tenant hosted service.
- **Live links from running programs** (`link_editor` in the generated Python) have no session, so a
  team server refuses their updates: use them with a local server.
- **Analysers run on the uploaded code** with the server's permissions: run it as an unprivileged
  user in a container, as the Dockerfile does.
