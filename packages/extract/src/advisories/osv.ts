/**
 * Known vulnerabilities of the dependencies, from the OSV database (osv.dev): the exact versions of the
 * lockfiles are asked about in batches, and each vulnerability's advisory gives its severity and the
 * versions that fix it. Only package names and versions are sent, never code, and never the project's
 * own packages (see lockfiles.ts) or those the config lists as private. Answers are cached for a day.
 *
 * Reports of malicious packages (OSV ids MAL-..., from the OpenSSF malicious-packages feed) are not
 * vulnerabilities to upgrade away from: they are a rule of their own, `malicious-dependency`. Given the
 * facts of the code, each finding says whether the code imports the package (reachability.ts).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AdvisoriesConfig } from '../config.js';
import type { Facts } from '../ir.js';
import type { Finding, Severity } from '../models.js';
import { matchesAny } from '../scan.js';
import { lockedPackages, type LockedPackage, type LockfileSource } from './lockfiles.js';
import { reachabilityOf, reachFix, reachSentence, reachSeverity, type AffectedSymbols, type Reachability } from './reachability.js';

export const OSV_URL = 'https://api.osv.dev';
const BATCH = 1000;
const CACHE_MS = 24 * 60 * 60 * 1000;
const SHOWN_IDS = 3;

/** The parts of an OSV advisory used here. */
export interface OsvVulnerability {
    id: string;
    summary?: string;
    aliases?: string[];
    database_specific?: { severity?: string; cwe_ids?: string[] };
    affected?: Array<AffectedSymbols & { package?: { name?: string; ecosystem?: string }; ranges?: Array<{ events?: Array<{ fixed?: string }> }> }>;
}

export interface AdvisoryOptions {
    /** Defaults to the global fetch (tests pass their own). */
    fetch?: typeof fetch;
    /** Where answers are cached (none when omitted). */
    cacheDir?: string;
    /** Folders and files left out (the config's `exclude`). */
    exclude?: string[];
    /** The facts of the code: each finding then says whether the code imports the package (reachability). */
    facts?: Facts;
    /** Where the lockfiles are read from (the disk by default). */
    lockfiles?: LockfileSource;
}

export interface AdvisoryResult {
    findings: Finding[];
    notes: string[];
}

export async function vulnerableDependencies(root: string, config: AdvisoriesConfig, options: AdvisoryOptions = {}): Promise<AdvisoryResult> {
    const all = lockedPackages(root, options.exclude, options.lockfiles);
    const sent = all.filter(p => !matchesAny(p.name, config.private ?? []));
    if (sent.length === 0) return { findings: [], notes: all.length ? [] : ['OSV: no lockfile with exact versions found (package-lock.json, poetry.lock, uv.lock, requirements.txt, Cargo.lock, go.mod, composer.lock, pom.xml).'] };
    const client = new OsvClient(config.url ?? OSV_URL, options.fetch ?? fetch, options.cacheDir);
    try {
        const ids = await client.query(sent);
        const advisories = await client.advisories([...new Set(ids.flat())]);
        const reach = options.facts ? reachabilityOf(options.facts, options.lockfiles?.read) : undefined;
        const findings = sent.flatMap((p, i) => {
            const vulns = ids[i].map(id => advisories.get(id) ?? { id });
            return vulns.length ? findingsOf(p, vulns, reach?.(p, vulns.flatMap(v => v.affected ?? []))) : [];
        });
        return { findings, notes: [checkedNote(sent.length, all.length - sent.length, findings)] };
    } catch (error) {
        return { findings: [], notes: [`OSV: the vulnerability database could not be asked (${(error as Error).message}).`] };
    }
}

/** Asks osv.dev, through a cache of a day. */
class OsvClient {
    constructor(
        private readonly url: string,
        private readonly fetcher: typeof fetch,
        private readonly cacheDir: string | undefined
    ) {}

    /** The ids of the vulnerabilities of each package, in order. */
    async query(packages: LockedPackage[]): Promise<string[][]> {
        const out: string[][] = [];
        for (let i = 0; i < packages.length; i += BATCH) {
            const queries = packages.slice(i, i + BATCH).map(p => ({ package: { name: p.name, ecosystem: p.ecosystem }, version: p.version }));
            const answer = await this.cached(`batch-${hash(JSON.stringify(queries))}`, () => this.post('/v1/querybatch', { queries }));
            const results = (answer as { results?: Array<{ vulns?: Array<{ id: string }> }> }).results ?? [];
            out.push(...queries.map((_, j) => (results[j]?.vulns ?? []).map(v => v.id)));
        }
        return out;
    }

    async advisories(ids: string[]): Promise<Map<string, OsvVulnerability>> {
        const found = new Map<string, OsvVulnerability>();
        for (const id of ids) found.set(id, (await this.cached(`vuln-${hash(id)}`, () => this.get(`/v1/vulns/${encodeURIComponent(id)}`))) as OsvVulnerability);
        return found;
    }

    private async post(path: string, body: unknown): Promise<unknown> {
        return this.answer(await this.fetcher(`${this.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    }

    private async get(path: string): Promise<unknown> {
        return this.answer(await this.fetcher(`${this.url}${path}`));
    }

    private async answer(response: Response): Promise<unknown> {
        if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
        return response.json();
    }

    private async cached(key: string, ask: () => Promise<unknown>): Promise<unknown> {
        const file = this.cacheDir ? join(this.cacheDir, `${key}.json`) : undefined;
        if (file && existsSync(file) && Date.now() - statSync(file).mtimeMs < CACHE_MS) return JSON.parse(readFileSync(file, 'utf8'));
        const value = await ask();
        if (file) {
            mkdirSync(this.cacheDir!, { recursive: true });
            writeFileSync(file, JSON.stringify(value));
        }
        return value;
    }
}

function hash(text: string): string {
    return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

const SEVERITY: Record<string, Severity> = { CRITICAL: 'error', HIGH: 'error', MODERATE: 'warning', MEDIUM: 'warning', LOW: 'info' };
const RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

function severityOf(v: OsvVulnerability): Severity {
    return SEVERITY[(v.database_specific?.severity ?? '').toUpperCase()] ?? 'warning';
}

/** The versions that fix the vulnerabilities of a package, from their advisories. */
function fixedVersions(p: LockedPackage, vulns: OsvVulnerability[]): string[] {
    const fixed = vulns.flatMap(v =>
        (v.affected ?? []).filter(a => a.package?.name === p.name).flatMap(a => (a.ranges ?? []).flatMap(r => (r.events ?? []).flatMap(e => (e.fixed ? [e.fixed] : []))))
    );
    return [...new Set(fixed)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function label(v: OsvVulnerability): string {
    const cve = v.aliases?.find(a => a.startsWith('CVE-'));
    return `${v.id}${cve && cve !== v.id ? ` (${cve})` : ''}${v.summary ? `: ${v.summary}` : ''}`;
}

function checkedNote(sent: number, kept: number, findings: Finding[]): string {
    const count = (rule: string) => new Set(findings.filter(f => f.rule === rule).map(f => f.subject)).size;
    const malicious = count('malicious-dependency');
    return `OSV: ${sent} locked package version(s) checked${kept ? `, ${kept} private one(s) not sent` : ''}; ${count('vulnerable-dependency')} with known vulnerabilities${malicious ? `, ${malicious} reported as malicious` : ''}.`;
}

/** A report of a malicious package (OpenSSF malicious-packages: MAL-...; GitHub's malware advisories: CWE-506). */
export function isMalicious(v: OsvVulnerability): boolean {
    return v.id.startsWith('MAL-') || !!v.aliases?.some(a => a.startsWith('MAL-')) || !!v.database_specific?.cwe_ids?.includes('CWE-506');
}

/** A package's findings: one for the malware reports, one for the vulnerabilities. */
function findingsOf(p: LockedPackage, vulns: OsvVulnerability[], reach: Reachability | undefined): Finding[] {
    const malware = vulns.filter(isMalicious);
    const others = vulns.filter(v => !isMalicious(v));
    const found = [...(malware.length ? [maliciousFinding(p, malware, reach)] : []), ...(others.length ? [vulnerableFinding(p, others, reach)] : [])];
    return reach?.imports.length ? found.map(f => ({ ...f, related: reach.imports })) : found;
}

const reachText = (reach: Reachability | undefined, name: string) => (reach ? ` ${reachSentence(reach, name)}` : '');

function maliciousFinding(p: LockedPackage, reports: OsvVulnerability[], reach: Reachability | undefined): Finding {
    const listed = reports.slice(0, SHOWN_IDS).map(label).join('; ');
    return {
        rule: 'malicious-dependency',
        category: 'security',
        severity: 'error',
        subject: `${p.name}@${p.version}`,
        message: `${p.file} installs ${p.name} ${p.version}, which is reported as malicious (OSV): ${listed}. Its code may already have run when it was installed (install scripts, imports in build tools).${reachText(reach, p.name)}`,
        fix: `Remove ${p.name}${reach?.kind === 'transitive' && reach.via ? ` (or ${reach.via[0]}, which brings it in)` : ''} from the manifest and the lockfile and delete the installed copy; check that the name is the package you meant (malicious packages imitate popular names), and if the report covers only some releases of a package you need (a compromised release), pin one it does not cover. Then rotate the credentials the machines that installed it could reach (developer machines, CI: tokens, SSH and cloud keys). See https://osv.dev/vulnerability/${reports[0].id}.`,
        loc: { file: p.file, line: p.line },
        source: 'osv'
    };
}

function vulnerableFinding(p: LockedPackage, vulns: OsvVulnerability[], reach: Reachability | undefined): Finding {
    const severity = reachSeverity(vulns.map(severityOf).sort((a, b) => RANK[a] - RANK[b])[0], reach);
    const fixed = fixedVersions(p, vulns);
    const listed = vulns.slice(0, SHOWN_IDS).map(label).join('; ');
    const more = vulns.length > SHOWN_IDS ? `; and ${vulns.length - SHOWN_IDS} more` : '';
    return {
        rule: 'vulnerable-dependency',
        category: 'security',
        severity,
        subject: `${p.name}@${p.version}`,
        message: `${p.file} installs ${p.name} ${p.version}, which has ${vulns.length} known vulnerabilit${vulns.length === 1 ? 'y' : 'ies'} (OSV): ${listed}${more}.${reachText(reach, p.name)}`,
        fix:
            (fixed.length
                ? `Upgrade ${p.name} to a version with the fixes (${fixed.join(', ')}), or to the latest, and update the lockfile. See https://osv.dev/vulnerability/${vulns[0].id}.`
                : `No fixed version is published: check https://osv.dev/vulnerability/${vulns[0].id} for a workaround, or replace ${p.name}.`) + reachFix(reach, p.name),
        loc: { file: p.file, line: p.line },
        source: 'osv'
    };
}
