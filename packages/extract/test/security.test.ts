import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeQuality, extractProject, formatFindings, maskSecret, rdjson, sarif, webReport, writeOutputs, securityFindings, type ExtractionResult, type Finding, type ProvenflowConfig } from '../src/index.js';
import { isPlaceholder } from '../src/security/text.js';
import { looksRandom } from '../src/security/secrets.js';

// Every token below is made when the test runs: no secret-shaped literal sits in this file, so
// neither ProvenFlow's own check nor a host's push protection mistakes it for a leak.
function random(length: number, seed: number, alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'): string {
    let state = seed;
    let out = '';
    for (let i = 0; i < length; i++) {
        state = (state * 1103515245 + 12345) % 2147483648;
        out += alphabet[Math.floor(state / 65536) % alphabet.length];
    }
    return out;
}
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const join2 = (...parts: string[]) => parts.join('');

function scan(files: Record<string, string>, config: ProvenflowConfig = {}): Finding[] {
    return securityFindings(Object.keys(files), f => files[f], config);
}
const rules = (findings: Finding[]) => findings.map(f => f.rule);

const TOKENS: Array<[string, string]> = [
    ['AWS access key id', join2('AK', 'IA', random(16, 1, UPPER))],
    ['GitHub token', join2('gh', 'p_', random(36, 2))],
    ['GitHub fine-grained token', join2('github', '_pat_', random(22, 3), '_', random(59, 4))],
    ['GitLab token', join2('gl', 'pat-', random(20, 5))],
    ['Slack token', join2('xo', 'xb-', random(12, 6, '0123456789'), '-', random(24, 7))],
    ['Stripe live key', join2('sk', '_live_', random(24, 8))],
    ['Google API key', join2('AI', 'za', random(35, 9))],
    ['Anthropic API key', join2('sk-', 'ant-api03-', random(90, 10))],
    ['npm token', join2('np', 'm_', random(36, 11))],
    ['JWT', `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: '1234567890', name: 'someone' })}.${random(43, 12)}`]
];

describe('hardcoded secrets', () => {
    it.each(TOKENS)('finds a %s, and shows only its first characters', (label, token) => {
        const findings = scan({ 'src/config.ts': `export const value = '${token}';\n` });
        expect(findings).toHaveLength(1);
        const [f] = findings;
        expect(f).toMatchObject({ rule: 'hardcoded-secret', category: 'security', severity: 'error', subject: label, loc: { file: 'src/config.ts', line: 1 } });
        expect(JSON.stringify(f)).not.toContain(token);
        expect(JSON.stringify(f)).not.toContain(token.slice(6));
        expect(f.message).toContain(maskSecret(token));
        expect(f.fix).toMatch(/environment|secret store/);
        expect(f.fix).toMatch(/rotate/);
    });

    it('finds an AWS secret access key, a private key block and a connection string password', () => {
        const secret = random(40, 13, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/+');
        const pem = [`-----BEGIN ${'RSA PRIVATE'} KEY-----`, ...Array.from({ length: 4 }, (_, i) => random(64, 20 + i)), '-----END RSA PRIVATE KEY-----'].join('\n');
        const password = random(14, 14);
        const findings = scan({
            '.env': `AWS_SECRET_ACCESS_KEY=${secret}\n`,
            'deploy/id_rsa': `${pem}\n`,
            'src/db.py': `URL = "postgresql://app:${password}@db.internal.example.org:5432/shop"\n`,
            'src/key.ts': `const key = "${pem.split('\n').join('\\n')}";\n`
        });
        expect(findings.map(f => [f.loc!.file, f.subject])).toEqual([
            ['.env', 'AWS secret access key'],
            ['deploy/id_rsa', 'private key'],
            ['src/db.py', 'connection string password'],
            ['src/key.ts', 'private key']
        ]);
        const text = JSON.stringify(findings);
        for (const s of [secret, password, pem.split('\n')[1]]) expect(text).not.toContain(s);
    });

    it('finds random values assigned to names that hold secrets', () => {
        const value = `${random(18, 30)}!9`;
        const findings = scan({
            'src/a.ts': `const config = { apiKey: '${value}' };\nlet password: string = "${value}";\n`,
            'src/b.py': `client_secret = "${value}"\n`,
            'src/c.go': `dbPassword := "${value}"\n`,
            'config/app.yml': `service:\n  auth_token: ${value}\n`,
            'src/d.ts': `const AUTH_TOKEN = ${value};\n`
        });
        expect(findings.map(f => `${f.loc!.file}:${f.loc!.line}:${f.subject}`)).toEqual(['src/a.ts:1:apiKey', 'src/a.ts:2:password', 'src/b.py:1:client_secret', 'src/c.go:1:dbPassword', 'config/app.yml:2:auth_token']);
        expect(JSON.stringify(findings)).not.toContain(value);
    });

    it('leaves placeholders, references and ordinary strings alone', () => {
        const findings = scan({
            'src/a.ts': [
                `const key = '${join2('AKIA', 'IOSFODNN7', 'EXAMPLE')}';`,
                `const token = '${join2('gh', 'p_')}${'x'.repeat(36)}';`,
                `const password = 'changeme';`,
                `const apiKey = '<your-api-key>';`,
                `const secret = '\${SECRET_VALUE}';`,
                `const token = process.env.TOKEN;`,
                `const password = 'my-secret-password';`,
                `const passwordField = '${random(20, 40)}';`,
                `const tokenUrl = 'https://auth.example.org/oauth/token';`,
                `if (token === '${random(20, 41)}') {}`,
                `const apiKey = 'API_KEY_FROM_ENV';`,
                `const secret = 'abcdefgh12345678';`
            ].join('\n'),
            'src/db.ts': ['postgres://app:${DB_PASSWORD}@db.example.org/shop', 'postgres://postgres:postgres@db/shop', `mysql://root:${random(12, 42)}@localhost/app`].map(u => `connect('${u}');`).join('\n'),
            'src/jwt.ts': `const unsigned = '${b64url({ alg: 'none' })}.${b64url({ sub: 'someone-here' })}.${random(20, 43)}';\n`,
            'src/pem.ts': `const HEADER = /-----BEGIN ${'PRIVATE'} KEY-----/;\n`,
            'README.md': `token: ${join2('gh', 'p_', random(36, 44))}\n`,
            'package-lock.json': `{ "integrity": "${join2('gh', 'p_', random(36, 45))}" }\n`
        });
        expect(findings).toEqual([]);
    });

    it('recognises placeholders and random-looking values', () => {
        for (const p of ['changeme', 'xxxxxxxx', '<token>', '${VAR}', '{{ secrets.TOKEN }}', '%(password)s', '$TOKEN', 'YOUR_API_KEY', 'your-token-here', 'test-token-123', 'abcdef123456']) expect(isPlaceholder(p), p).toBe(true);
        expect(looksRandom(random(24, 50))).toBe(true);
        expect(looksRandom('user-password-input')).toBe(false);
        expect(looksRandom('superSecretValue')).toBe(false);
        expect(looksRandom('config.json')).toBe(false);
    });

    it('tells words from random values in linear time, even on a long near-match', () => {
        const started = performance.now();
        expect(looksRandom(`${'a'.repeat(40)}1-${'b'.repeat(40)}!`)).toBe(false); // repeated letters: low entropy
        expect(performance.now() - started).toBeLessThan(100);
        for (const words of ['abc', 'Abc', 'abcDef', 'AbcDefGhi', 'ABC', '123']) expect(looksRandom(`${words}-${words}`), words).toBe(false);
    });

    it('reports secrets in tests and fixtures as notes', () => {
        const token = join2('gh', 'p_', random(36, 60));
        const findings = scan({ 'src/auth.test.ts': `const t = '${token}';\n`, 'test/fixtures/app/settings.py': `TOKEN = "${token}"\n` });
        expect(findings.map(f => f.severity)).toEqual(['info', 'info']);
        expect(findings[0].message).toContain('test or a fixture');
    });

    it('masks all but a few characters', () => {
        expect(maskSecret('ghp_0123456789abcdefghij')).toBe('ghp_********');
        expect(maskSecret('abcdefghijkl')).toBe('ab********');
        expect(maskSecret('short')).toBe('********');
    });

    it('is turned off with security.secrets: false', () => {
        expect(scan({ 'src/a.ts': `const t = '${TOKENS[1][1]}';\n` }, { security: { secrets: false } })).toEqual([]);
    });
});

describe('the secrets in the outputs', () => {
    let root: string;
    let result: ExtractionResult;
    const token = join2('gh', 'p_', random(36, 70));

    beforeAll(async () => {
        root = mkdtempSync(join(tmpdir(), 'pflow-secrets-'));
        mkdirSync(join(root, 'src'));
        writeFileSync(join(root, 'src', 'client.ts'), `export const GITHUB = '${token}';\nexport function hello(): string {\n    return 'hi';\n}\n`);
        writeFileSync(join(root, 'Dockerfile'), 'FROM node\nCOPY . .\n');
        result = await extractProject(root, { analyzers: false, confirm: false });
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it('reaches the findings of an analysis, with the docs section as help', () => {
        expect(result.findings.filter(f => f.category === 'security').map(f => f.rule).sort()).toEqual(['hardcoded-secret', 'iac-docker-latest-tag', 'iac-docker-root-user']);
        const rule = (sarif(result) as { runs: Array<{ tool: { driver: { rules: Array<{ id: string; helpUri: string }> } } }> }).runs[0].tool.driver.rules.find(r => r.id === 'hardcoded-secret');
        expect(rule?.helpUri).toMatch(/#secrets-and-infrastructure-as-code$/);
    });

    it('never prints the secret in the report, SARIF, Code Quality or rdjson', () => {
        const written = writeOutputs(result, join(root, '.provenflow'));
        const report = readFileSync(written.report, 'utf8');
        for (const out of [report, formatFindings(result), JSON.stringify(webReport(result)), JSON.stringify(sarif(result)), JSON.stringify(codeQuality(result)), JSON.stringify(rdjson(result))]) {
            expect(out).toContain('ghp_********');
            expect(out).not.toContain(token.slice(4, 20));
        }
    });

    it('has its section in docs/code-model-checking.md', () => {
        const docs = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'code-model-checking.md'), 'utf8');
        const anchors = [...docs.matchAll(/^#+ (.*)$/gm)].map(m => m[1].toLowerCase().replace(/[^\w\- ]/g, '').replace(/ /g, '-'));
        expect(anchors).toContain('secrets-and-infrastructure-as-code');
    });
});

const DOCKERFILE = `FROM node AS build
RUN npm ci
FROM python:latest
FROM build AS test
ADD https://example.org/tool.tar.gz /opt/
RUN apt-get update && \\
    curl -fsSL https://example.org/install.sh | sh
ENV API_TOKEN=${random(24, 80)} LOG_LEVEL=debug
ARG NPM_TOKEN
CMD ["node", "server.js"]
`;

const SAFE_DOCKERFILE = `FROM node:22.11-alpine@sha256:${random(64, 81, '0123456789abcdef')} AS build
ARG VERSION=1.0
FROM build
ADD --checksum=sha256:${random(64, 82, '0123456789abcdef')} https://example.org/tool.tar.gz /opt/
COPY . /app
RUN curl -fsSL -o install.sh https://example.org/install.sh && sha256sum -c install.sha256
RUN --mount=type=secret,id=token npm ci
USER node
`;

describe('Dockerfile rules', () => {
    it('finds root, unpinned images, ADD of a URL, curl | sh and secrets in ENV/ARG', () => {
        const findings = scan({ 'Dockerfile': DOCKERFILE });
        expect(findings.filter(f => f.rule.startsWith('iac-')).map(f => `${f.rule}:${f.loc!.line}:${f.severity}`)).toEqual([
            'iac-docker-latest-tag:1:warning',
            'iac-docker-latest-tag:3:warning',
            'iac-docker-root-user:4:warning',
            'iac-docker-add-url:5:warning',
            'iac-docker-curl-pipe-shell:6:warning',
            'iac-docker-secret-in-env:8:error',
            'iac-docker-secret-in-env:9:warning'
        ]);
        expect(JSON.stringify(findings)).not.toContain(random(24, 80));
    });

    it('accepts pinned images, a non-root user, checked downloads and build secrets', () => {
        expect(scan({ 'docker/Dockerfile.prod': SAFE_DOCKERFILE })).toEqual([]);
        expect(rules(scan({ 'Dockerfile': 'FROM node:22\nUSER root\n' }))).toEqual(['iac-docker-root-user']);
        expect(rules(scan({ 'Dockerfile': 'FROM gcr.io/distroless/nodejs22:nonroot\n' }))).toEqual([]);
    });

    it('is turned off with security.iac: false', () => {
        expect(scan({ 'Dockerfile': DOCKERFILE }, { security: { iac: false } }).filter(f => f.rule.startsWith('iac-'))).toEqual([]);
    });
});

const expr = (e: string) => `\${{ ${e} }}`;
const SHA = random(40, 90, '0123456789abcdef');

const UNSAFE_WORKFLOW = `name: triage
on:
  pull_request_target:
    types: [opened]
permissions: write-all
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${expr('github.event.pull_request.head.sha')}
      - uses: someone/setup-thing@main
      - run: echo "${expr('github.event.issue.title')}"
      - name: Greet
        run: |
          echo "hello"
          git checkout ${expr('github.head_ref')}
      - uses: actions/github-script@${SHA}
        with:
          script: |
            const body = "${expr('github.event.comment.body')}";
`;

const SAFE_WORKFLOW = `name: ci
on:
  pull_request:
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA} # v4.2.2
        with:
          ref: ${expr('github.event.pull_request.head.sha')}
      - uses: ./.github/actions/setup
      - run: echo "PR ${expr('github.event.pull_request.number')}"
      - env:
          TITLE: ${expr('github.event.pull_request.title')}
        run: echo "$TITLE"
`;

describe('GitHub Actions rules', () => {
    it('finds unpinned actions, pull_request_target checkouts, write-all and script injection', () => {
        const findings = scan({ '.github/workflows/triage.yml': UNSAFE_WORKFLOW });
        expect(findings.map(f => `${f.rule}:${f.loc!.line}:${f.severity}`)).toEqual([
            'iac-gha-write-all-permissions:5:warning',
            'iac-gha-unpinned-action:10:info',
            'iac-gha-pr-target-checkout:12:error',
            'iac-gha-unpinned-action:13:warning',
            'iac-gha-script-injection:14:error',
            'iac-gha-script-injection:18:error',
            'iac-gha-script-injection:22:error'
        ]);
        expect(findings.find(f => f.rule === 'iac-gha-script-injection')!.subject).toBe('github.event.issue.title');
    });

    it('accepts pinned actions, local actions, read permissions and values passed through env', () => {
        expect(scan({ '.github/workflows/ci.yml': SAFE_WORKFLOW })).toEqual([]);
    });

    it('notes a workflow whose jobs declare no permissions, but not one whose jobs all do', () => {
        const job = (name: string, permissions: boolean) => `  ${name}:\n    runs-on: ubuntu-latest\n${permissions ? '    permissions:\n      contents: read\n' : ''}    steps:\n      - run: echo hi\n`;
        const missing = scan({ '.github/workflows/a.yaml': `on: push\njobs:\n${job('test', true)}${job('lint', false)}` });
        expect(missing.map(f => `${f.rule}:${f.loc!.line}:${f.severity}`)).toEqual(['iac-gha-missing-permissions:2:info']);
        expect(missing[0].message).toContain('lint');
        expect(scan({ '.github/workflows/b.yaml': `on: push\njobs:\n${job('test', true)}${job('lint', true)}` })).toEqual([]);
    });

    it('checks the steps of composite actions', () => {
        const digest = random(64, 91, '0123456789abcdef');
        const action = `name: setup\nruns:\n  using: composite\n  steps:\n    - uses: someone/cache@v2\n    - uses: docker://alpine@sha256:${digest}\n    - uses: docker://alpine:3.20\n    - run: echo "${expr('github.event.pull_request.body')}"\n      shell: bash\n`;
        const findings = scan({ 'action.yml': action });
        expect(findings.map(f => `${f.rule}:${f.loc!.line}`)).toEqual(['iac-gha-unpinned-action:5', 'iac-gha-unpinned-action:7', 'iac-gha-script-injection:8']);
        expect(findings[1].fix).toContain('docker://alpine@sha256:<digest>');
    });
});

const UNSAFE_TF = `resource "aws_s3_bucket" "assets" {
  bucket = "assets"
  acl    = "public-read"
}

resource "aws_security_group" "web" {
  name = "web"
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group_rule" "rdp" {
  type              = "ingress"
  from_port         = 3000
  to_port           = 4000
  protocol          = "tcp"
  cidr_blocks       = [
    "0.0.0.0/0",
  ]
  security_group_id = aws_security_group.web.id
}

resource "google_compute_firewall" "ssh" {
  name          = "ssh"
  source_ranges = ["0.0.0.0/0"]
  allow {
    protocol = "tcp"
    ports    = ["22", "80"]
  }
}

resource "azurerm_network_security_rule" "rdp" {
  direction                  = "Inbound"
  access                     = "Allow"
  source_address_prefix      = "*"
  destination_port_range     = "3389"
}

resource "aws_ebs_volume" "data" {
  size = 100
}

resource "aws_db_instance" "main" {
  engine            = "postgres"
  storage_encrypted = false
  tags = {
    Name = "main"
  }
}

resource "google_storage_bucket_iam_member" "public" {
  bucket = "site"
  role   = "roles/storage.objectViewer"
  member = "allUsers"
}
`;

const SAFE_TF = `resource "aws_s3_bucket_acl" "assets" {
  bucket = aws_s3_bucket.assets.id
  acl    = "private" # never public-read
}

resource "aws_security_group" "web" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["10.0.0.0/8"]
  }
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_ebs_volume" "data" {
  size      = 100
  encrypted = true
}

resource "aws_rds_cluster" "main" {
  storage_encrypted = true
  master_password   = var.db_password
}
`;

describe('Terraform rules', () => {
    it('finds public buckets, SSH and RDP open to the internet, and unencrypted storage', () => {
        expect(scan({ 'infra/main.tf': UNSAFE_TF }).map(f => `${f.rule}:${f.loc!.line}:${f.subject}`)).toEqual([
            'iac-tf-public-bucket:3:aws_s3_bucket.assets',
            'iac-tf-open-security-group:8:aws_security_group.web',
            'iac-tf-open-security-group:22:aws_security_group_rule.rdp',
            'iac-tf-open-security-group:33:google_compute_firewall.ssh',
            'iac-tf-open-security-group:42:azurerm_network_security_rule.rdp',
            'iac-tf-unencrypted-storage:49:aws_ebs_volume.data',
            'iac-tf-unencrypted-storage:55:aws_db_instance.main',
            'iac-tf-public-bucket:64:google_storage_bucket_iam_member.public'
        ]);
    });

    it('accepts private buckets, restricted or HTTPS-only ingress and encrypted storage', () => {
        expect(scan({ 'infra/main.tf': SAFE_TF })).toEqual([]);
        expect(scan({ 'infra/ebs.tf': 'resource "aws_ebs_encryption_by_default" "on" {\n  enabled = true\n}\nresource "aws_ebs_volume" "data" {\n  size = 1\n}\n' })).toEqual([]);
    });
});
