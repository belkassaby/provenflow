/**
 * ProvenFlow's own security checks, which need no external tool: hardcoded secrets in source and
 * configuration files (`hardcoded-secret`). On by default; turned off with
 * `"security": { "secrets": false }`.
 */
import type { ProvenflowConfig } from '../config.js';
import type { Finding } from '../models.js';
import { mayHoldSecrets, secretFindings } from './secrets.js';

export { maskSecret } from './text.js';

/** Larger files are generated or data, not written by hand. */
const MAX_BYTES = 1024 * 1024;

/** Whether a file is looked at by the security checks the config turns on. */
export function securityScanned(config: ProvenflowConfig): (file: string) => boolean {
    const secrets = config.security?.secrets !== false;
    return file => secrets && mayHoldSecrets(file);
}

/** The findings of the security checks on the given files (paths relative to the project). */
export function securityFindings(files: string[], read: (file: string) => string | undefined, config: ProvenflowConfig): Finding[] {
    const secrets = config.security?.secrets !== false;
    const findings: Finding[] = [];
    for (const file of files) {
        const text = read(file);
        if (!text || text.length > MAX_BYTES || text.includes('\0')) continue;
        if (secrets && mayHoldSecrets(file)) findings.push(...secretFindings(file, text));
    }
    return findings;
}
