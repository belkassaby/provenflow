/**
 * The licences of the locked dependencies, checked against `advisories.licenses` (deny and allow lists
 * of SPDX ids or globs). They are read without the network: from the lockfile (package-lock.json v2+,
 * composer.lock), the installed package (node_modules/<name>/package.json), the installed Python
 * distribution (*.dist-info/METADATA: License-Expression, License, classifiers) or Cargo's registry
 * cache (Cargo.toml). Off unless the policy has `deny` or `allow`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AdvisoriesConfig, LicensePolicy } from '../config.js';
import type { Finding } from '../models.js';
import { normalize as pythonName } from '../quality/dependencies.js';
import { matchesAny } from '../scan.js';
import { lockedPackages, type LockedPackage, type LockfileSource } from './lockfiles.js';
import { licenceRejections, parseLicence } from './spdx.js';

export interface LicenceResult {
    findings: Finding[];
    notes: string[];
}

/** Whether the policy asks for a check. */
export function licencePolicyOn(policy: LicensePolicy | undefined): policy is LicensePolicy {
    return !!(policy?.deny?.length || policy?.allow?.length);
}

export function dependencyLicences(root: string, config: AdvisoriesConfig, exclude: string[] = [], lockfiles: LockfileSource = {}): LicenceResult {
    const policy = config.licenses;
    if (!licencePolicyOn(policy)) return { findings: [], notes: [] };
    const packages = lockedPackages(root, exclude, lockfiles).filter(p => !matchesAny(p.name, config.private ?? []) && (policy.dev || !p.dev));
    if (packages.length === 0) return { findings: [], notes: ['Licences: no lockfile with exact versions found.'] };
    const reader = licenceReader(root, packages);
    const read = packages.map(p => ({ p, licence: reader(p) }));
    const knownIn = new Set(read.filter(r => r.licence).map(r => r.p.file));
    const findings = read.flatMap(({ p, licence }) => (licence ? checked(p, licence, policy) : knownIn.has(p.file) ? [unknownFinding(p)] : []));
    const unread = [...new Set(read.filter(r => !knownIn.has(r.p.file)).map(r => r.p.file))];
    return { findings, notes: [summary(read.length, findings), ...unread.map(file => `Licences: none of the packages of ${file} has a licence that can be read without the network (install the dependencies before the analysis).`)] };
}

function summary(checkedCount: number, findings: Finding[]): string {
    const count = (rule: string) => findings.filter(f => f.rule === rule).length;
    return `Licences: ${checkedCount} locked package version(s) checked; ${count('dependency-licence')} not accepted, ${count('dependency-licence-unknown')} unknown.`;
}

function checked(p: LockedPackage, licence: string, policy: LicensePolicy): Finding[] {
    const expr = parseLicence(licence);
    if (!expr) return [unknownFinding(p, licence)];
    const reasons = licenceRejections(expr, policy);
    if (reasons.length === 0) return [];
    return [
        {
            rule: 'dependency-licence',
            category: 'dependencies',
            severity: policy.severity ?? 'error',
            subject: `${p.name}@${p.version}`,
            message: `${p.file} installs ${p.name} ${p.version}, licensed ${licence}: ${reasons.join('; ')} by advisories.licenses in provenflow.config.json.`,
            fix: `Replace ${p.name} with a package under an accepted licence, or obtain a licence that permits your use. If your legal review accepts it, add the licence to advisories.licenses.allow, or add an ignore entry for this package with the reason.`,
            loc: { file: p.file, line: p.line },
            source: 'analysis'
        }
    ];
}

function unknownFinding(p: LockedPackage, text?: string): Finding {
    return {
        rule: 'dependency-licence-unknown',
        category: 'dependencies',
        severity: 'info',
        subject: `${p.name}@${p.version}`,
        message: text
            ? `${p.file} installs ${p.name} ${p.version}, whose licence "${text}" is not an SPDX expression: it cannot be checked against advisories.licenses.`
            : `${p.file} installs ${p.name} ${p.version}, whose licence could not be read (not in the lockfile, and no installed copy that records one): it cannot be checked against advisories.licenses.`,
        fix: text ? `Read the licence of ${p.name} and, if it is acceptable, add an ignore entry for this package with the reason.` : `Install the dependencies before the analysis, or check the licence of ${p.name} by hand and add an ignore entry with the reason.`,
        loc: { file: p.file, line: p.line },
        source: 'analysis'
    };
}

// ------------------------------------------------------------------------------- reading

type Reader = (p: LockedPackage) => string | undefined;

/** Reads each package's licence: lockfile first, then the installed copy. Python's installed distributions are indexed once. */
function licenceReader(root: string, packages: LockedPackage[]): Reader {
    let python: Map<string, string[]> | undefined;
    const pythonIndex = () => (python ??= distributions(root, packages));
    const readers: Partial<Record<LockedPackage['ecosystem'], Reader>> = {
        npm: p => npmLicence(root, p),
        PyPI: p => pythonLicence(pythonIndex(), p),
        'crates.io': p => cargoLicence(p)
    };
    return p => p.license?.trim() || readers[p.ecosystem]?.(p);
}

function readJson<T>(path: string): T | undefined {
    try {
        return JSON.parse(readFileSync(path, 'utf8')) as T;
    } catch {
        return undefined;
    }
}

type NpmLicenceField = string | { type?: string } | undefined;

/** node_modules/<name>/package.json: `license` (a string, or the old `{ type }`), or the old `licenses` list (any of them). */
function npmLicence(root: string, p: LockedPackage): string | undefined {
    if (!p.path) return undefined;
    const json = readJson<{ license?: NpmLicenceField; licenses?: NpmLicenceField[] }>(join(root, dirname(p.file), p.path, 'package.json'));
    const text = (field: NpmLicenceField) => (typeof field === 'string' ? field : field?.type);
    const list = (json?.licenses ?? []).map(text).filter((t): t is string => !!t);
    return text(json?.license) ?? (list.length ? list.join(' OR ') : undefined);
}

/** The folders where Python distributions are installed: the project's virtual environments, else python3's own. */
function sitePackages(root: string, packages: LockedPackage[]): string[] {
    const bases = [...new Set(['.', ...packages.map(p => dirname(p.file))])].flatMap(dir => ['.venv', 'venv', 'env'].map(v => join(root, dir, v)));
    const local = bases.filter(existsSync).flatMap(venv => [join(venv, 'Lib', 'site-packages'), ...list(join(venv, 'lib')).map(py => join(venv, 'lib', py, 'site-packages'))]).filter(existsSync);
    if (local.length) return local;
    const r = spawnSync('python3', ['-I', '-c', 'import json, site; print(json.dumps(site.getsitepackages() + [site.getusersitepackages()]))'], { encoding: 'utf8', timeout: 10_000 });
    try {
        return r.status === 0 ? (JSON.parse(r.stdout) as string[]) : [];
    } catch {
        return [];
    }
}

function list(dir: string): string[] {
    try {
        return readdirSync(dir);
    } catch {
        return [];
    }
}

/** The installed distributions' `<name>-<version>.dist-info` folders, by normalised name. */
function distributions(root: string, packages: LockedPackage[]): Map<string, string[]> {
    const index = new Map<string, string[]>();
    if (!packages.some(p => p.ecosystem === 'PyPI')) return index;
    for (const site of sitePackages(root, packages)) {
        for (const entry of list(site)) {
            const m = /^(.+)-([^-]+)\.dist-info$/.exec(entry);
            if (m) index.set(pythonName(m[1]), [...(index.get(pythonName(m[1])) ?? []), join(site, entry)]);
        }
    }
    return index;
}

function pythonLicence(index: Map<string, string[]>, p: LockedPackage): string | undefined {
    const dirs = index.get(pythonName(p.name)) ?? [];
    const dir = dirs.find(d => d.endsWith(`-${p.version}.dist-info`)) ?? dirs[0];
    if (!dir) return undefined;
    try {
        return metadataLicence(readFileSync(join(dir, 'METADATA'), 'utf8'));
    } catch {
        return undefined;
    }
}

/** Free-text licence names (Python's `License:` field and trove classifiers) and their SPDX ids. */
const LICENCE_NAMES: Record<string, string> = {
    mit: 'MIT',
    'mit license': 'MIT',
    'apache software license': 'Apache-2.0',
    'apache 2.0': 'Apache-2.0',
    'apache-2': 'Apache-2.0',
    'apache 2': 'Apache-2.0',
    'apache license 2.0': 'Apache-2.0',
    'apache license, version 2.0': 'Apache-2.0',
    'apache license version 2.0': 'Apache-2.0',
    'isc license (iscl)': 'ISC',
    'isc license': 'ISC',
    'mozilla public license 2.0 (mpl 2.0)': 'MPL-2.0',
    'python software foundation license': 'PSF-2.0',
    'the unlicense (unlicense)': 'Unlicense',
    'gnu general public license v2 (gplv2)': 'GPL-2.0-only',
    'gnu general public license v2 or later (gplv2+)': 'GPL-2.0-or-later',
    'gnu general public license v3 (gplv3)': 'GPL-3.0-only',
    'gnu general public license v3 or later (gplv3+)': 'GPL-3.0-or-later',
    'gnu lesser general public license v2 (lgplv2)': 'LGPL-2.0-only',
    'gnu lesser general public license v2 or later (lgplv2+)': 'LGPL-2.0-or-later',
    'gnu lesser general public license v3 (lgplv3)': 'LGPL-3.0-only',
    'gnu lesser general public license v3 or later (lgplv3+)': 'LGPL-3.0-or-later',
    'gnu affero general public license v3': 'AGPL-3.0-only',
    'gnu affero general public license v3 or later (agplv3+)': 'AGPL-3.0-or-later',
    'eclipse public license 2.0 (epl-2.0)': 'EPL-2.0',
    'bsd license': 'BSD',
    bsd: 'BSD'
};

const spdxOf = (name: string) => LICENCE_NAMES[name.trim().toLowerCase()] ?? name.trim();

/** METADATA headers: License-Expression (PEP 639), else a short License field, else the License classifiers (any of them). */
export function metadataLicence(text: string): string | undefined {
    const headers = text.split(/\r?\n\r?\n/)[0];
    const header = (name: string) => new RegExp(`^${name}:[ \\t]*(.*)$`, 'mi').exec(headers)?.[1]?.trim();
    const expression = header('License-Expression');
    if (expression) return expression;
    const lines = headers.split(/\r?\n/);
    const at = lines.findIndex(line => /^License:/i.test(line));
    const field = at < 0 ? undefined : lines[at].slice('License:'.length).trim();
    // A licence's whole text continues on indented lines: only a short name is used.
    const multiline = at >= 0 && /^\s+\S/.test(lines[at + 1] ?? '');
    if (field && field.length <= 64 && !multiline && !/^unknown$/i.test(field)) return spdxOf(field);
    const classifiers = [...headers.matchAll(/^Classifier:\s*License\s*::\s*(?:OSI Approved\s*::\s*)?(.+)$/gm)].map(m => spdxOf(m[1])).filter(c => !/^OSI Approved$/i.test(c));
    return classifiers.length ? [...new Set(classifiers)].join(' OR ') : undefined;
}

/** Cargo's registry cache (~/.cargo/registry/src/<index>/<name>-<version>/Cargo.toml): its `license`. */
function cargoLicence(p: LockedPackage): string | undefined {
    const registry = join(process.env['CARGO_HOME'] ?? join(homedir(), '.cargo'), 'registry', 'src');
    for (const index of list(registry)) {
        try {
            const toml = readFileSync(join(registry, index, `${p.name}-${p.version}`, 'Cargo.toml'), 'utf8');
            const licence = /^license\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
            if (licence) return licence.replace(/\//g, ' OR ');
        } catch {
            // not in this index
        }
    }
    return undefined;
}
