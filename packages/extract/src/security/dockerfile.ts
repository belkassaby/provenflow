/**
 * Dockerfile rules: an image that runs as root, a base image without a pinned tag, `ADD` of a URL,
 * a script piped from the network into a shell, and secrets passed in `ENV` or `ARG` (both stay in
 * the image's history).
 */
import type { Finding } from '../models.js';
import { isPlaceholder, isSecretName, securityFinding } from './text.js';

export const DOCKERFILE = /(^|\/)(Dockerfile|Containerfile)([.-][^/]*)?$|\.(dockerfile|containerfile)$/i;

interface Instruction {
    keyword: string;
    args: string;
    line: number;
}

/** The instructions, with continuation lines joined and comments left out. */
export function dockerInstructions(text: string): Instruction[] {
    const out: Instruction[] = [];
    let current: Instruction | undefined;
    text.split('\n').forEach((raw, i) => {
        const line = raw.replace(/\r$/, '');
        if (!current && /^\s*(#.*)?$/.test(line)) return;
        const continued = /\\\s*$/.test(line);
        const body = line.replace(/\\\s*$/, '');
        if (current) current.args += ` ${body.trim()}`;
        else {
            const m = /^\s*([A-Za-z]+)\s*(.*)$/.exec(body);
            current = { keyword: (m?.[1] ?? '').toUpperCase(), args: (m?.[2] ?? '').trim(), line: i + 1 };
        }
        if (!continued) {
            out.push(current);
            current = undefined;
        }
    });
    if (current) out.push(current);
    return out;
}

type Rule = (file: string, instructions: Instruction[]) => Finding[];

/** The image of a FROM (without --platform), and its stage name. */
function fromImage(args: string): { image: string; stage?: string } {
    const parts = args.split(/\s+/).filter(p => !p.startsWith('--'));
    const as = parts.findIndex(p => p.toLowerCase() === 'as');
    return { image: parts[0] ?? '', stage: as >= 0 ? parts[as + 1]?.toLowerCase() : undefined };
}

const unpinnedImage: Rule = (file, instructions) => {
    const stages = new Set<string>();
    const findings: Finding[] = [];
    for (const ins of instructions.filter(i => i.keyword === 'FROM')) {
        const { image, stage } = fromImage(ins.args);
        const name = image.toLowerCase();
        const exempt = name === 'scratch' || stages.has(name) || image.includes('$') || image.includes('@sha256:');
        if (stage) stages.add(stage);
        const tag = /:([^/:]+)$/.exec(image)?.[1];
        if (exempt || (tag && tag !== 'latest')) continue;
        findings.push(
            securityFinding({
                rule: 'iac-docker-latest-tag',
                severity: 'warning',
                subject: image,
                message: `The base image ${image} ${tag ? 'uses the latest tag' : 'has no tag'}: each build may pull a different image, with different packages and vulnerabilities.`,
                fix: `Pin the image to a version tag, and better to its digest (${image.replace(/:latest$/, '')}:<version>@sha256:<digest>); update it on purpose, e.g. with Dependabot or Renovate.`,
                file,
                line: ins.line
            })
        );
    }
    return findings;
};

const ROOT = /^(root|0)(:(root|0))?$/;

const runsAsRoot: Rule = (file, instructions) => {
    const lastFrom = instructions.map(i => i.keyword).lastIndexOf('FROM');
    if (lastFrom < 0) return [];
    const from = instructions[lastFrom];
    if (/nonroot|distroless.*:nonroot|rootless/i.test(from.args) || fromImage(from.args).image.toLowerCase() === 'scratch') return [];
    const user = instructions.slice(lastFrom).filter(i => i.keyword === 'USER').pop();
    if (user && !ROOT.test(user.args.trim())) return [];
    return [
        securityFinding({
            rule: 'iac-docker-root-user',
            severity: 'warning',
            subject: fromImage(from.args).image,
            message: user ? 'The image\'s last USER is root: its process runs as root in the container.' : 'The final stage sets no USER: its process runs as root in the container, so a compromised process starts with every privilege the container has.',
            fix: 'Create an unprivileged user and switch to it before the entry point: RUN useradd --create-home --uid 10001 app, then USER app (or USER 10001).',
            file,
            line: (user ?? from).line
        })
    ];
};

const addUrl: Rule = (file, instructions) =>
    instructions
        .filter(i => i.keyword === 'ADD' && /(^|\s)https?:\/\//i.test(i.args) && !/--checksum=/.test(i.args))
        .map(i =>
            securityFinding({
                rule: 'iac-docker-add-url',
                severity: 'warning',
                subject: 'ADD',
                message: 'ADD downloads a URL into the image without checking what it gets: a changed or hijacked file goes into the build unnoticed.',
                fix: 'Download it in a RUN step that checks a known checksum (curl -fsSL -o file URL && echo "<sha256>  file" | sha256sum -c -), or give ADD --checksum=sha256:<digest>; use COPY for local files.',
                file,
                line: i.line
            })
        );

const PIPE_TO_SHELL = /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(-?\w+=\S+\s+)*(sh|bash|zsh|ash|dash|ksh|python[\d.]*|perl|ruby|node)\b/;

const curlPipeShell: Rule = (file, instructions) =>
    instructions
        .filter(i => i.keyword === 'RUN' && PIPE_TO_SHELL.test(i.args))
        .map(i =>
            securityFinding({
                rule: 'iac-docker-curl-pipe-shell',
                severity: 'warning',
                subject: 'RUN',
                message: 'A script downloaded from the network is piped straight into a shell: whatever the server returns that day runs in the build, unchecked.',
                fix: 'Download the script to a file, check it against a pinned checksum (sha256sum -c) or signature, then run it; or install the tool from a package with a pinned version.',
                file,
                line: i.line
            })
        );

/** The variables an ENV or ARG sets: KEY=value pairs, or the old ENV KEY value form. */
function variables(ins: Instruction): Array<{ name: string; value?: string }> {
    if (ins.keyword === 'ENV' && !ins.args.includes('=')) {
        const [name, ...rest] = ins.args.split(/\s+/);
        return [{ name, value: rest.join(' ') || undefined }];
    }
    return [...ins.args.matchAll(/([A-Za-z_][\w.-]*)(?:=("[^"]*"|'[^']*'|\S*))?/g)].map(m => ({ name: m[1], value: m[2]?.replace(/^["']|["']$/g, '') || undefined }));
}

const secretInEnv: Rule = (file, instructions) =>
    instructions
        .filter(i => i.keyword === 'ENV' || i.keyword === 'ARG')
        .flatMap(i => variables(i).filter(v => isSecretName(v.name)).map(v => ({ i, v })))
        .map(({ i, v }) => {
            const literal = !!v.value && !isPlaceholder(v.value);
            return securityFinding({
                rule: 'iac-docker-secret-in-env',
                severity: literal ? 'error' : 'warning',
                subject: v.name,
                message: `${i.keyword} ${v.name} ${literal ? 'sets a secret in the Dockerfile' : 'passes a secret to the build'}: ${i.keyword === 'ENV' ? 'ENV values are stored in the image and visible to anyone who can pull it (docker inspect)' : 'build arguments are recorded in the image history (docker history)'}.`,
                fix: 'Mount the secret only for the step that needs it (RUN --mount=type=secret,id=token, with docker build --secret id=token,env=TOKEN), or give it to the container at run time from a secret store; rotate it if it was ever pushed in an image.',
                file,
                line: i.line
            });
        });

const RULES: Rule[] = [unpinnedImage, runsAsRoot, addUrl, curlPipeShell, secretInEnv];

export function dockerfileFindings(file: string, text: string): Finding[] {
    const instructions = dockerInstructions(text);
    return RULES.flatMap(rule => rule(file, instructions));
}
