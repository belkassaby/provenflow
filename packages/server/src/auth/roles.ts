/**
 * Roles of a team server (sign-in configured) and the role each API route needs:
 *
 * - viewer: opens diagrams, models, reports and C4 views;
 * - editor: also runs analyses and checks (nuXmv, pflow extract, fixes) and applies edits;
 * - admin: also changes the shared LLM settings.
 *
 * Every /api route has an entry in ROUTE_ROLES. A route without one is refused (403), and a test
 * fails when a registered route has no entry.
 */
export type Role = 'viewer' | 'editor' | 'admin';

export const ROLES: readonly Role[] = ['viewer', 'editor', 'admin'];

const RANK: Record<Role, number> = { viewer: 1, editor: 2, admin: 3 };

/** `METHOD path`, with the path as the route registers it, and the least role that may call it. */
export const ROUTE_ROLES: Readonly<Record<string, Role>> = {
    'GET /api/session': 'viewer',
    'GET /api/health': 'viewer',
    'GET /api/catalogue': 'viewer',
    'GET /api/llm-settings': 'viewer',
    'GET /api/extract/runs/:id': 'viewer',
    'GET /api/live/:channel/stream': 'viewer',
    'GET /api/live/:channel/commands': 'editor',
    'POST /api/live/:channel': 'editor',
    'POST /api/live/:channel/command': 'editor',
    'POST /api/verify': 'editor',
    'POST /api/nurv': 'editor',
    'POST /api/extract': 'editor',
    'POST /api/fix': 'editor',
    'POST /api/verify-change': 'editor',
    'POST /api/apply': 'editor',
    'POST /api/apply-edits': 'editor',
    'POST /api/c4/discover': 'editor',
    'POST /api/c4/save': 'editor',
    'PUT /api/llm-settings': 'admin',
    'POST /api/llm-settings/test': 'admin'
};

export function isRole(value: unknown): value is Role {
    return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** Whether `role` is `least` or above it. */
export function atLeast(role: Role, least: Role): boolean {
    return RANK[role] >= RANK[least];
}

/** `/api/live/:channel` as a regular expression: each `:name` is one path segment. */
function patternOf(path: string): RegExp {
    const escaped = path.split('/').map(part => (part.startsWith(':') ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    return new RegExp(`^${escaped.join('/')}/?$`);
}

const COMPILED = Object.entries(ROUTE_ROLES).map(([key, role]) => {
    const [method, path] = key.split(' ');
    return { method, pattern: patternOf(path), role };
});

/** The least role a request needs, or undefined for a route with no entry (refused). */
export function requiredRole(method: string, path: string): Role | undefined {
    // HEAD is answered by the GET route.
    const asked = method === 'HEAD' ? 'GET' : method;
    return COMPILED.find(r => r.method === asked && r.pattern.test(path))?.role;
}

/** The value at a dotted path of the claims (`realm_access.roles` for Keycloak). */
function claimAt(claims: Record<string, unknown>, path: string): unknown {
    return path.split('.').reduce<unknown>((value, key) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined), claims);
}

function claimValues(claims: Record<string, unknown>, path: string): string[] {
    const value = claimAt(claims, path);
    if (typeof value === 'string') return value.split(/[\s,]+/).filter(Boolean);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

export interface RoleMapping {
    /** The claim with the user's groups or roles (`groups`, `roles`, `realm_access.roles`). */
    roleClaim: string;
    /** The claim values that give each role. */
    roles: Partial<Record<Role, string[]>>;
    /** The role of a signed-in user whose claim names none of them; `none` refuses them. */
    defaultRole: Role | 'none';
}

/** The highest role the claims give, else the default role (undefined: not allowed in). */
export function roleFromClaims(claims: Record<string, unknown>, mapping: RoleMapping): Role | undefined {
    const values = new Set(claimValues(claims, mapping.roleClaim));
    const granted = [...ROLES].reverse().find(role => (mapping.roles[role] ?? []).some(v => values.has(v)));
    return granted ?? (mapping.defaultRole === 'none' ? undefined : mapping.defaultRole);
}
