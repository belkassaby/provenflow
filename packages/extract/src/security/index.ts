/**
 * ProvenFlow's own security checks, which need no external tool: hardcoded secrets in source and
 * configuration files (`hardcoded-secret`), and infrastructure as code (`iac-…`): Dockerfiles,
 * GitHub Actions workflows and composite actions, and Terraform. Each is on by default and turned
 * off with `"security": { "secrets": false }` or `{ "iac": false }`.
 */
import type { ProvenflowConfig } from '../config.js';
import type { Finding } from '../models.js';
import { DOCKERFILE, dockerfileFindings } from './dockerfile.js';
import { mayHoldSecrets, secretFindings } from './secrets.js';
import { TERRAFORM, terraformFindings } from './terraform.js';
import { ACTION, WORKFLOW, workflowFindings } from './workflows.js';

export { secretsIn } from './secrets.js';
export { maskSecret } from './text.js';

/** Larger files are generated or data, not written by hand. */
const MAX_BYTES = 1024 * 1024;

function iacFindings(file: string, text: string): Finding[] {
    if (DOCKERFILE.test(file)) return dockerfileFindings(file, text);
    if (WORKFLOW.test(file) || ACTION.test(file)) return workflowFindings(file, text);
    if (TERRAFORM.test(file)) return terraformFindings(file, text);
    return [];
}

/** Whether a file is looked at by the security checks the config turns on. */
export function securityScanned(config: ProvenflowConfig): (file: string) => boolean {
    const secrets = config.security?.secrets !== false;
    const iac = config.security?.iac !== false;
    return file => (secrets && mayHoldSecrets(file)) || (iac && (DOCKERFILE.test(file) || WORKFLOW.test(file) || ACTION.test(file) || TERRAFORM.test(file)));
}

/** The findings of the security checks on the given files (paths relative to the project). */
export function securityFindings(files: string[], read: (file: string) => string | undefined, config: ProvenflowConfig): Finding[] {
    const secrets = config.security?.secrets !== false;
    const iac = config.security?.iac !== false;
    const findings: Finding[] = [];
    for (const file of files) {
        const text = read(file);
        if (!text || text.length > MAX_BYTES || text.includes('\0')) continue;
        if (secrets && mayHoldSecrets(file)) findings.push(...secretFindings(file, text));
        if (iac) findings.push(...iacFindings(file, text));
    }
    return findings;
}
