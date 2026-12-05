/**
 * Terraform rules, on the blocks and attributes of each .tf file (a light reading of HCL, not a full
 * parser): storage buckets readable by anyone, firewalls open to the internet on SSH (22) or RDP
 * (3389), and storage left unencrypted at rest. Values given through variables are not followed.
 */
import type { Finding } from '../models.js';
import { securityFinding } from './text.js';

export const TERRAFORM = /\.tf$/;

interface Attribute {
    value: string;
    line: number;
}

export interface Block {
    type: string;
    labels: string[];
    line: number;
    attrs: Map<string, Attribute>;
    blocks: Block[];
}

const BLOCK_OPEN = /^([A-Za-z_][\w-]*)((?:\s+"[^"]*"|\s+[A-Za-z_][\w-]*)*)\s*\{$/;
const ATTRIBUTE = /^([A-Za-z_][\w-]*)\s*=\s*(.*)$/;

function stripComment(line: string): string {
    return line.replace(/(^|[^:"])(#|\/\/).*$/, '$1').trim();
}

/** Brackets and braces opened and not closed in a value (strings left out). */
function depth(value: string): number {
    const bare = value.replace(/"(?:[^"\\]|\\.)*"/g, '""');
    return (bare.match(/[[{(]/g)?.length ?? 0) - (bare.match(/[\]})]/g)?.length ?? 0);
}

interface Reader {
    lines: string[];
    index: number;
}

/** A value spanning lines (a list, a map, a heredoc), joined. */
function readValue(reader: Reader, first: string): string {
    const heredoc = /^<<-?\s*([A-Z_]+)\s*$/.exec(first)?.[1];
    let value = first;
    let open = heredoc ? 0 : depth(first);
    while ((heredoc || open > 0) && reader.index + 1 < reader.lines.length) {
        const next = reader.lines[++reader.index];
        if (heredoc && next.trim() === heredoc) break;
        const part = heredoc ? next : stripComment(next);
        value += ` ${part}`;
        open += heredoc ? 0 : depth(part);
    }
    return value;
}

/** The blocks of a Terraform file, nested. */
export function terraformBlocks(text: string): Block[] {
    const root: Block = { type: '', labels: [], line: 0, attrs: new Map(), blocks: [] };
    const stack = [root];
    const reader: Reader = { lines: text.split('\n'), index: -1 };
    while (++reader.index < reader.lines.length) {
        const line = stripComment(reader.lines[reader.index]);
        const top = stack[stack.length - 1];
        const open = BLOCK_OPEN.exec(line);
        const attr = ATTRIBUTE.exec(line);
        if (open) {
            const block: Block = { type: open[1], labels: [...open[2].matchAll(/"([^"]*)"|([A-Za-z_][\w-]*)/g)].map(m => m[1] ?? m[2]), line: reader.index + 1, attrs: new Map(), blocks: [] };
            top.blocks.push(block);
            stack.push(block);
        } else if (attr) {
            const start = reader.index + 1;
            top.attrs.set(attr[1], { value: readValue(reader, attr[2]), line: start });
        }
        else if (line.startsWith('}') && stack.length > 1) stack.pop();
    }
    return root.blocks;
}

/** The resources of a file, with their type. */
function resources(blocks: Block[], ...types: string[]): Block[] {
    return blocks.filter(b => b.type === 'resource' && types.includes(b.labels[0]));
}

function unquote(value: string | undefined): string {
    return (value ?? '').trim().replace(/^"|"$/g, '');
}

function name(b: Block): string {
    return `${b.labels[0]}.${b.labels[1] ?? ''}`;
}

const PUBLIC_ACLS = new Set(['public-read', 'public-read-write', 'authenticated-read']);

/** Each attribute that makes a bucket or container public, with what it does. */
function publicAttributes(blocks: Block[]): Array<{ b: Block; at: Attribute; what: string }> {
    const out: Array<{ b: Block; at: Attribute; what: string }> = [];
    const add = (b: Block, key: string, test: (v: string) => boolean, what: string) => {
        const at = b.attrs.get(key);
        if (at && test(unquote(at.value))) out.push({ b, at, what });
    };
    for (const b of resources(blocks, 'aws_s3_bucket', 'aws_s3_bucket_acl')) add(b, 'acl', v => PUBLIC_ACLS.has(v), 'the bucket\'s ACL lets anyone read it');
    for (const b of resources(blocks, 'google_storage_bucket_iam_member', 'google_storage_bucket_iam_binding', 'google_storage_bucket_access_control', 'google_storage_default_object_access_control')) {
        for (const key of ['member', 'members', 'entity']) add(b, key, v => /allUsers|allAuthenticatedUsers/.test(v), 'the bucket is granted to allUsers or allAuthenticatedUsers');
    }
    for (const b of resources(blocks, 'azurerm_storage_container')) add(b, 'container_access_type', v => v === 'blob' || v === 'container', 'the container allows anonymous reads');
    for (const b of resources(blocks, 'azurerm_storage_account')) {
        for (const key of ['allow_nested_items_to_be_public', 'allow_blob_public_access']) add(b, key, v => v === 'true', 'the account allows public containers');
    }
    return out;
}

function publicBuckets(file: string, blocks: Block[]): Finding[] {
    return publicAttributes(blocks).map(({ b, at, what }) =>
        securityFinding({
            rule: 'iac-tf-public-bucket',
            severity: 'error',
            subject: name(b),
            message: `${name(b)} is public: ${what}, so its objects can be listed or downloaded by anyone on the internet.`,
            fix: 'Keep the storage private (acl = "private", no allUsers members, container_access_type = "private"), block public access (aws_s3_bucket_public_access_block with all four settings true), and serve public files through a CDN with signed URLs or an explicit read-only policy.',
            file,
            line: at.line
        })
    );
}

const ANYWHERE = /"(0\.0\.0\.0\/0|::\/0|\*|Internet|Any)"/;

/** Whether a port range (numbers or "22", "1000-2000", "*") covers SSH or RDP. */
function coversAdminPort(from: string | undefined, to?: string): boolean {
    const f = unquote(from);
    if (f === '*' || f === '-1') return true;
    const [low, high] = f.includes('-') ? f.split('-').map(Number) : [Number(f), Number(unquote(to ?? from))];
    return Number.isFinite(low) && Number.isFinite(high) && [22, 3389].some(p => low <= p && p <= high);
}

/** AWS ingress rules (nested ingress blocks, aws_security_group_rule, aws_vpc_security_group_ingress_rule) open to anywhere on 22 or 3389. */
function openAwsRules(blocks: Block[]): Array<{ b: Block; line: number }> {
    const groups = resources(blocks, 'aws_security_group').flatMap(b => b.blocks.filter(i => i.type === 'ingress').map(rule => ({ b, rule })));
    const rules = resources(blocks, 'aws_security_group_rule', 'aws_vpc_security_group_ingress_rule')
        .filter(b => b.labels[0] !== 'aws_security_group_rule' || unquote(b.attrs.get('type')?.value) === 'ingress')
        .map(b => ({ b, rule: b }));
    return [...groups, ...rules]
        .filter(({ rule }) => ['cidr_blocks', 'ipv6_cidr_blocks', 'cidr_ipv4', 'cidr_ipv6'].some(k => /0\.0\.0\.0\/0|::\/0/.test(rule.attrs.get(k)?.value ?? '')))
        .filter(({ rule }) => ['-1', 'all'].includes(unquote(rule.attrs.get('protocol')?.value ?? rule.attrs.get('ip_protocol')?.value)) || coversAdminPort(rule.attrs.get('from_port')?.value, rule.attrs.get('to_port')?.value))
        .map(({ b, rule }) => ({ b, line: rule.line }));
}

/** GCP firewalls from anywhere allowing 22 or 3389, and Azure inbound rules from anywhere to them. */
function openGcpAzureRules(blocks: Block[]): Array<{ b: Block; line: number }> {
    const gcp = resources(blocks, 'google_compute_firewall')
        .filter(b => /0\.0\.0\.0\/0/.test(b.attrs.get('source_ranges')?.value ?? '') && unquote(b.attrs.get('direction')?.value || 'INGRESS') === 'INGRESS')
        .filter(b => b.blocks.some(a => a.type === 'allow' && (unquote(a.attrs.get('protocol')?.value) === 'all' || [...(a.attrs.get('ports')?.value ?? '').matchAll(/"([^"]+)"/g)].some(p => coversAdminPort(p[1])))))
        .map(b => ({ b, line: b.line }));
    const azureRules = [...resources(blocks, 'azurerm_network_security_rule').map(b => ({ b, rule: b })), ...resources(blocks, 'azurerm_network_security_group').flatMap(b => b.blocks.filter(r => r.type === 'security_rule').map(rule => ({ b, rule })))];
    const azure = azureRules
        .filter(({ rule }) => unquote(rule.attrs.get('direction')?.value) === 'Inbound' && unquote(rule.attrs.get('access')?.value) === 'Allow' && ANYWHERE.test(rule.attrs.get('source_address_prefix')?.value ?? ''))
        .filter(({ rule }) => coversAdminPort(rule.attrs.get('destination_port_range')?.value))
        .map(({ b, rule }) => ({ b, line: rule.line }));
    return [...gcp, ...azure];
}

function openFirewalls(file: string, blocks: Block[]): Finding[] {
    return [...openAwsRules(blocks), ...openGcpAzureRules(blocks)].map(({ b, line }) =>
        securityFinding({
            rule: 'iac-tf-open-security-group',
            severity: 'error',
            subject: name(b),
            message: `${name(b)} lets the whole internet (0.0.0.0/0) reach SSH (22) or RDP (3389): these ports are scanned and brute-forced constantly.`,
            fix: 'Allow only known address ranges (a VPN or office CIDR), or close the port and connect through a bastion, AWS Systems Manager Session Manager, GCP IAP or Azure Bastion.',
            file,
            line
        })
    );
}

/** Resource types encrypted at rest only when an attribute says so, and that attribute. */
const ENCRYPTION: Record<string, string> = {
    aws_ebs_volume: 'encrypted',
    aws_efs_file_system: 'encrypted',
    aws_db_instance: 'storage_encrypted',
    aws_rds_cluster: 'storage_encrypted',
    aws_elasticache_replication_group: 'at_rest_encryption_enabled'
};

function unencryptedStorage(file: string, blocks: Block[]): Finding[] {
    const byDefault = blocks.some(b => b.type === 'resource' && b.labels[0] === 'aws_ebs_encryption_by_default');
    return resources(blocks, ...Object.keys(ENCRYPTION))
        .filter(b => !(byDefault && b.labels[0] === 'aws_ebs_volume') && !b.attrs.has('replicate_source_db') && !b.attrs.has('snapshot_identifier'))
        .filter(b => unquote(b.attrs.get(ENCRYPTION[b.labels[0]])?.value) !== 'true')
        .map(b => {
            const key = ENCRYPTION[b.labels[0]];
            const at = b.attrs.get(key);
            return securityFinding({
                rule: 'iac-tf-unencrypted-storage',
                severity: 'warning',
                subject: name(b),
                message: `${name(b)} is not encrypted at rest (${key} is ${at ? unquote(at.value) : 'not set, and defaults to false'}): its data, snapshots and backups are readable by anyone who gets hold of them.`,
                fix: `Set ${key} = true (with kms_key_id for a customer-managed key); an existing volume or database has to be re-created from an encrypted snapshot.`,
                file,
                line: at?.line ?? b.line
            });
        });
}

export function terraformFindings(file: string, text: string): Finding[] {
    const blocks = terraformBlocks(text);
    return [...publicBuckets(file, blocks), ...openFirewalls(file, blocks), ...unencryptedStorage(file, blocks)].sort((a, b) => a.loc!.line - b.loc!.line);
}
