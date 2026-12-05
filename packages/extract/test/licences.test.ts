import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { dependencyLicences, metadataLicence } from '../src/advisories/licences.js';
import { licenceRejections, parseLicence, type LicenceRules } from '../src/advisories/spdx.js';
import { extractProject } from '../src/project.js';
import { runReview } from '../src/review-run.js';

const scratch = mkdtempSync(join(tmpdir(), 'provenflow-licences-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function write(root: string, files: Record<string, string>): void {
    for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
    }
}

const entry = (name: string, version: string, extra: Record<string, unknown> = {}) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, ...extra });

const LOCK = {
    name: 'shop',
    lockfileVersion: 3,
    packages: {
        '': { name: 'shop', license: 'UNLICENSED' },
        'node_modules/lodash': entry('lodash', '4.17.21', { license: 'MIT' }),
        'node_modules/dual': entry('dual', '1.0.0', { license: '(MIT OR GPL-3.0-only)' }),
        'node_modules/copyleft': entry('copyleft', '2.0.0', { license: 'AGPL-3.0-or-later' }),
        'node_modules/old-style': entry('old-style', '0.1.0'),
        'node_modules/mystery': entry('mystery', '0.0.1'),
        'node_modules/eula': entry('eula', '3.0.0', { license: 'SEE LICENSE IN EULA.txt' }),
        'node_modules/test-tool': entry('test-tool', '5.0.0', { license: 'GPL-2.0-only', dev: true }),
        'node_modules/@acme/billing': entry('@acme/billing', '1.0.0', { license: 'GPL-3.0-only' })
    }
};

function npmProject(): string {
    const root = mkdtempSync(join(scratch, 'npm-'));
    write(root, {
        'package-lock.json': JSON.stringify(LOCK, null, 2),
        'node_modules/old-style/package.json': JSON.stringify({ name: 'old-style', licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }] })
    });
    return root;
}

const METADATA = (headers: string) => `Metadata-Version: 2.1\nName: x\nVersion: 1\n${headers}\n\nThe description.\n`;

function pythonProject(): string {
    const root = mkdtempSync(join(scratch, 'py-'));
    const site = '.venv/lib/python3.12/site-packages';
    write(root, {
        'requirements.txt': 'requests==2.32.0\nsix==1.16.0\ngplthing==1.0\nnolicence==0.1\n',
        [`${site}/requests-2.32.0.dist-info/METADATA`]: METADATA('License: Apache 2.0\nClassifier: License :: OSI Approved :: Apache Software License'),
        [`${site}/six-1.16.0.dist-info/METADATA`]: METADATA('License-Expression: MIT'),
        [`${site}/gplthing-1.0.dist-info/METADATA`]: METADATA('License: GNU GENERAL PUBLIC LICENSE\n        Version 3, 29 June 2007\nClassifier: License :: OSI Approved :: GNU General Public License v3 (GPLv3)'),
        [`${site}/nolicence-0.1.dist-info/METADATA`]: METADATA('Summary: nothing')
    });
    return root;
}

describe('SPDX licence expressions', () => {
    const rejected = (text: string, rules: LicenceRules) => licenceRejections(parseLicence(text)!, rules);

    it('accepts an OR when one side is accepted, and an AND only when every side is', () => {
        expect(rejected('MIT OR GPL-3.0-only', { deny: ['GPL-*'] })).toEqual([]);
        expect(rejected('MIT AND GPL-3.0-only', { deny: ['GPL-*'] })).toEqual(['GPL-3.0-only is denied ("GPL-*")']);
        expect(rejected('(GPL-2.0-only OR GPL-3.0-only) AND MIT', { deny: ['gpl-*'] })).toEqual(['GPL-2.0-only is denied ("gpl-*")', 'GPL-3.0-only is denied ("gpl-*")']);
        expect(rejected('mit or apache-2.0', { allow: ['MIT'] })).toEqual([]);
    });

    it('checks allow lists, globs and exceptions', () => {
        expect(rejected('BSD-3-Clause', { allow: ['MIT', 'Apache-2.0'] })).toEqual(['BSD-3-Clause is not allowed']);
        expect(rejected('BSD-3-Clause', { allow: ['BSD-*'] })).toEqual([]);
        expect(rejected('AGPL-3.0-only', { deny: ['AGPL-3.0-only'] })).toEqual(['AGPL-3.0-only is denied']);
        expect(rejected('GPL-2.0-only WITH Classpath-exception-2.0', { deny: ['GPL-*'] })).toEqual(['GPL-2.0-only WITH Classpath-exception-2.0 is denied ("GPL-*")']);
        expect(rejected('GPL-2.0-only WITH Classpath-exception-2.0', { deny: ['GPL-*'], allow: ['GPL-2.0-only WITH Classpath-exception-2.0', 'MIT'] })).toEqual([]);
        expect(rejected('GPL-2.0+', { deny: ['GPL-2.0'] })).toEqual(['GPL-2.0+ is denied ("GPL-2.0")']);
    });

    it('does not read free text as an expression', () => {
        expect(parseLicence('SEE LICENSE IN LICENSE.md')).toBeUndefined();
        expect(parseLicence('MIT OR')).toBeUndefined();
        expect(parseLicence('(MIT')).toBeUndefined();
        expect(parseLicence('UNLICENSED')).toEqual({ id: 'UNLICENSED' });
    });
});

describe('licences of the dependencies', () => {
    it('is off unless deny or allow is given', () => {
        expect(dependencyLicences(npmProject(), { licenses: {} })).toEqual({ findings: [], notes: [] });
        expect(dependencyLicences(npmProject(), {})).toEqual({ findings: [], notes: [] });
    });

    it('reads npm licences from the lockfile and the installed package.json, leaving out dev and private packages', () => {
        const r = dependencyLicences(npmProject(), { private: ['@acme/*'], licenses: { deny: ['GPL-*', 'AGPL-*'] } });
        const by = (subject: string) => r.findings.find(f => f.subject === subject);
        expect(r.findings.map(f => `${f.rule} ${f.subject} ${f.severity}`).sort()).toEqual([
            'dependency-licence copyleft@2.0.0 error',
            'dependency-licence-unknown eula@3.0.0 info',
            'dependency-licence-unknown mystery@0.0.1 info'
        ]);
        expect(by('copyleft@2.0.0')).toMatchObject({ category: 'dependencies', loc: { file: 'package-lock.json' } });
        expect(by('copyleft@2.0.0')!.message).toContain('licensed AGPL-3.0-or-later: AGPL-3.0-or-later is denied ("AGPL-*")');
        expect(by('eula@3.0.0')!.message).toContain('"SEE LICENSE IN EULA.txt" is not an SPDX expression');
        expect(r.notes[0]).toBe('Licences: 6 locked package version(s) checked; 1 not accepted, 2 unknown.');
    });

    it('applies an allow list, the configured severity and dev dependencies when asked', () => {
        const r = dependencyLicences(npmProject(), { licenses: { allow: ['MIT', 'Apache-2.0'], severity: 'warning', dev: true } });
        const rejected = r.findings.filter(f => f.rule === 'dependency-licence').map(f => f.subject).sort();
        expect(rejected).toEqual(['@acme/billing@1.0.0', 'copyleft@2.0.0', 'test-tool@5.0.0']);
        expect(r.findings.find(f => f.subject === 'test-tool@5.0.0')).toMatchObject({ severity: 'warning' });
        expect(r.findings.find(f => f.subject === 'test-tool@5.0.0')!.message).toContain('GPL-2.0-only is not allowed');
    });

    it('reads Python licences from the installed METADATA: License-Expression, a short License, the classifiers', () => {
        const r = dependencyLicences(pythonProject(), { licenses: { allow: ['MIT', 'Apache-2.0', 'BSD*'] } });
        expect(r.findings.map(f => `${f.rule} ${f.subject}`).sort()).toEqual(['dependency-licence gplthing@1.0', 'dependency-licence-unknown nolicence@0.1']);
        expect(r.findings.find(f => f.subject === 'gplthing@1.0')!.message).toContain('licensed GPL-3.0-only: GPL-3.0-only is not allowed');
    });

    it('notes a lockfile none of whose licences can be read, instead of a finding per package', () => {
        const root = mkdtempSync(join(scratch, 'bare-'));
        write(root, { 'poetry.lock': '[[package]]\nname = "zzz-not-installed-anywhere"\nversion = "0.0.1"\n' });
        const r = dependencyLicences(root, { licenses: { deny: ['GPL-*'] } });
        expect(r.findings).toEqual([]);
        expect(r.notes[1]).toMatch(/none of the packages of poetry.lock has a licence that can be read without the network/);
    });

    it('reads the METADATA fields in order', () => {
        expect(metadataLicence(METADATA('License-Expression: MIT OR Apache-2.0\nLicense: whatever'))).toBe('MIT OR Apache-2.0');
        expect(metadataLicence(METADATA('License: MIT License'))).toBe('MIT');
        expect(metadataLicence(METADATA('License: UNKNOWN\nClassifier: License :: OSI Approved :: BSD License\nClassifier: License :: OSI Approved :: MIT License'))).toBe('BSD OR MIT');
        expect(metadataLicence(METADATA('Summary: none'))).toBeUndefined();
    });

    it('runs in the analysis without --osv when the config sets a policy', async () => {
        const root = npmProject();
        write(root, { 'index.js': "const _ = require('lodash');\nmodule.exports = _;\n" });
        const r = await extractProject(root, { analyzers: false, confirm: false, config: { advisories: { licenses: { deny: ['AGPL-*'] } } } });
        expect(r.findings.filter(f => f.rule === 'dependency-licence').map(f => f.subject)).toEqual(['copyleft@2.0.0']);
        expect(r.notes.some(n => n.startsWith('Licences: '))).toBe(true);
    });
});

describe('a review of a change to the lockfile only', () => {
    it('reads the base revision\'s lockfile, so a newly locked package is new', async () => {
        const root = mkdtempSync(join(scratch, 'review-'));
        const lock = (packages: Record<string, unknown>) => JSON.stringify({ name: 'shop', lockfileVersion: 3, packages: { '': { name: 'shop' }, ...packages } }, null, 2);
        const config = { advisories: { licenses: { deny: ['AGPL-*'] } }, hotspots: false as const };
        write(root, { 'package-lock.json': lock({ 'node_modules/lodash': entry('lodash', '4.17.21', { license: 'MIT' }) }), 'src/index.ts': 'export const one = 1;\n' });
        const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Jane', GIT_AUTHOR_EMAIL: 'jane@example.org', GIT_COMMITTER_NAME: 'Jane', GIT_COMMITTER_EMAIL: 'jane@example.org' } });
        git('init', '-q');
        git('add', '.');
        git('commit', '-qm', 'base');
        write(root, { 'package-lock.json': lock({ 'node_modules/lodash': entry('lodash', '4.17.21', { license: 'MIT' }), 'node_modules/copyleft': entry('copyleft', '2.0.0', { license: 'AGPL-3.0-or-later' }) }) });
        git('commit', '-qam', 'Add copyleft');
        const run = await runReview(root, { analyzers: false, confirm: false, config, base: 'HEAD~1', newOnly: true, baseline: false, failOn: 'error' });
        expect(run.relevant.filter(f => f.rule === 'dependency-licence').map(f => f.subject)).toEqual(['copyleft@2.0.0']);
        expect(run.failing.map(f => f.rule)).toContain('dependency-licence');
    });
});
