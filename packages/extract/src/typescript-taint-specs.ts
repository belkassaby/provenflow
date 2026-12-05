/**
 * What the TypeScript/JavaScript taint analysis knows about libraries: the sources of untrusted data
 * (Express and Node), the sinks by kind, the sanitisers and the calls that pass data on. Callees are
 * matched on their canonical name: the module an identifier was imported from (`child_process.exec`,
 * `fs.readFile`), or the receiver and method as written (`res.send`, `db.query`).
 */
import type { TaintKind } from './ir.js';

/** What the analysis knows of a value derived from a source. */
export interface FlowTraits {
    /** A string (a field of the request), not the whole request object. */
    str?: boolean;
    /** Built after a fixed scheme and host, or a fixed path: cannot change where a URL points. */
    pathOnly?: boolean;
    /** Concatenated with SQL text. */
    sql?: boolean;
}

export interface Callee {
    /** Canonical name: `child_process.exec`, `res.send`, `eval`. */
    name: string;
    /** The method called, for `receiver.method(...)`. */
    method?: string;
    /** The receiver as written, for `receiver.method(...)`. */
    receiver?: string;
    /** The name comes from an import or a require. */
    imported: boolean;
}

export interface CallInfo {
    receiver?: string;
    /** Keys of the object literals passed (`{ shell: true }`, `{ root: ... }`), with their literal values. */
    options: Map<string, string>;
}

export interface SinkSpec {
    kind: TaintKind;
    callee: RegExp;
    /** Arguments that must not carry untrusted data (all when omitted). */
    args?: number[];
    /** Only for names that come from an import (a library), not from a local variable of the same name. */
    imported?: boolean;
    /** Only when some option enables it (`{ shell: true }`). */
    when?: (call: CallInfo) => boolean;
    /** Only for data that looks like it (a string, a URL whose host the code does not fix...). */
    accept?: (flow: FlowTraits, call: CallInfo) => boolean;
}

const DATABASE = /(^|\.)(db|sql|pool|conn|connection|client|knex|sequelize|prisma|database|pg|mysql|sqlite|tx|trx|em|manager|repository)$/i;
const RESPONSE = '(res|response|reply)';
const urlNotFixed = (flow: FlowTraits) => !flow.pathOnly;

export const SINKS: SinkSpec[] = [
    { kind: 'command-injection', callee: /^child_process\.(exec|execSync)$/, args: [0], imported: true },
    { kind: 'command-injection', callee: /^child_process\.(spawn|spawnSync|execFile|execFileSync)$/, args: [0, 1], imported: true, when: call => call.options.get('shell') === 'true' },
    { kind: 'command-injection', callee: /^shelljs\.exec$/, args: [0], imported: true },
    { kind: 'code-injection', callee: /^(globalThis\.|window\.)?eval$/, args: [0] },
    { kind: 'code-injection', callee: /^(globalThis\.)?Function$/ },
    { kind: 'code-injection', callee: /^vm\.(runInNewContext|runInThisContext|runInContext|compileFunction|Script)$/, args: [0], imported: true },
    { kind: 'code-injection', callee: /^(setTimeout|setInterval)$/, args: [0], accept: flow => !!flow.str },
    { kind: 'sql-injection', callee: /\.(query|execute|raw|unsafe|exec|whereRaw|orderByRaw|\$queryRawUnsafe|\$executeRawUnsafe)$/, args: [0], accept: (flow, call) => !!flow.sql || DATABASE.test(call.receiver ?? '') },
    { kind: 'path-traversal', callee: /^fs\.(copyFile|copyFileSync|rename|renameSync|symlink|symlinkSync)$/, args: [0, 1], imported: true },
    { kind: 'path-traversal', callee: /^fs\.(readFile|readFileSync|writeFile|writeFileSync|appendFile|appendFileSync|createReadStream|createWriteStream|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|readdir|readdirSync|open|openSync)$/, args: [0], imported: true },
    { kind: 'path-traversal', callee: new RegExp(`^${RESPONSE}\\.(sendFile|download)$`), args: [0], when: call => !call.options.has('root') },
    { kind: 'xss', callee: new RegExp(`^${RESPONSE}\\.(send|write|end)$`), args: [0], accept: flow => !!flow.str },
    { kind: 'xss', callee: /^document\.(write|writeln)$/ },
    { kind: 'xss', callee: /\.insertAdjacentHTML$/, args: [1] },
    { kind: 'open-redirect', callee: new RegExp(`^${RESPONSE}\\.(redirect|location)$`), accept: urlNotFixed },
    { kind: 'deserialization', callee: /^(node-serialize\.unserialize|v8\.deserialize)$/, args: [0], imported: true },
    { kind: 'ssrf', callee: /^(globalThis\.)?fetch$/, args: [0], accept: urlNotFixed },
    { kind: 'ssrf', callee: /^(node-fetch|axios|got|request|superagent|needle|undici\.(request|fetch))$/, args: [0], imported: true, accept: urlNotFixed },
    { kind: 'ssrf', callee: /^(axios|got|superagent|needle)\.(get|post|put|patch|delete|head|request|options)$/, args: [0], imported: true, accept: urlNotFixed },
    { kind: 'ssrf', callee: /^(http|https)\.(get|request)$/, args: [0], imported: true, accept: urlNotFixed }
];

/** Properties whose assignment renders markup. */
export const HTML_PROPERTIES = /^(innerHTML|outerHTML)$/;

/** The first sink spec a call matches (constructors: `new Function`, `new vm.Script`). */
export function sinkFor(callee: Callee): SinkSpec | undefined {
    return SINKS.find(s => s.callee.test(callee.name) && (!s.imported || callee.imported));
}

const SOURCES = /^(req|request)\.(query|body|params|headers|cookies|signedCookies)(?=$|[.[])/;
const CALL_SOURCES = /^(req|request)\.(get|header|param)$/;
/** NestJS parameter decorators that hand a handler request data. */
export const SOURCE_DECORATORS = /^(Query|Param|Body|Headers|Req|Request)$/;

/** The source a member path reads (`req.query.id` → `req.query`), if any. */
export function sourceOf(path: string): string | undefined {
    const request = SOURCES.exec(path);
    if (request) return `${request[1]}.${request[2]}`;
    return /^process\.argv(?=$|[.[])/.test(path) ? 'process.argv' : undefined;
}

/** `req.get('X-Header')` and the like. */
export function callSourceOf(callee: string): string | undefined {
    return CALL_SOURCES.test(callee) ? `${callee}()` : undefined;
}

const ALL: TaintKind[] = ['command-injection', 'code-injection', 'sql-injection', 'path-traversal', 'xss', 'open-redirect', 'deserialization', 'ssrf'];

const SANITISERS: Array<[RegExp, TaintKind[]]> = [
    [/^(parseInt|parseFloat|Number|Boolean|Number\.(parseInt|parseFloat|isInteger|isFinite)|isNaN|Math\.\w+)$/, ALL],
    [/^encodeURIComponent$/, ['xss', 'path-traversal', 'open-redirect', 'ssrf']],
    [/^path\.basename$/, ['path-traversal']],
    [/(^|\.)(escape|escapeHtml|escapeHTML|htmlEscape|sanitizeHtml|sanitize|encodeHTML)$/, ['xss', 'sql-injection']],
    [/(^|\.)(escapeId|escapeIdentifier|escapeLiteral)$/, ['sql-injection']],
    [/^(shell-quote\.quote|shell-escape|shellescape)$/, ['command-injection']]
];

/** The kinds of sinks a call makes its result safe for, if it is a sanitiser. */
export function sanitiserOf(callee: string): TaintKind[] | undefined {
    return SANITISERS.find(([re]) => re.test(callee))?.[1];
}

export function cleansAll(kinds: TaintKind[]): boolean {
    return kinds.length === ALL.length;
}

/** Functions and constructors whose result carries their arguments' data. */
export const PROPAGATORS = /^(String|path\.(join|resolve|normalize|relative|format)|decodeURIComponent|decodeURI|JSON\.(parse|stringify)|util\.format|Buffer\.from|Array\.from|Object\.(values|entries|keys|assign|fromEntries)|URL|URLSearchParams|url\.(parse|resolve|format)|querystring\.parse)$/;
/** Methods whose result says something about the receiver but does not carry its text. */
export const NON_STRING_METHODS = /^(includes|startsWith|endsWith|test|has|indexOf|lastIndexOf|some|every|localeCompare|charCodeAt|codePointAt|search|findIndex|isArray)$/;
/** Methods that carry their arguments' data into their result (or receiver). */
export const ARGUMENT_METHODS = /^(concat|replace|replaceAll|join|format|push|unshift|set|append|add)$/;
/** Methods that put their arguments into the receiver. */
export const MUTATING_METHODS = /^(push|unshift|set|append|add)$/;
/** Properties that are numbers or booleans whatever the object holds. */
export const CLEAN_PROPERTIES = /^(length|size|byteLength)$/;

/** The canonical name of a module: `node:fs` → `fs`, `fs/promises` → `fs`. */
export function canonicalModule(module: string): string {
    const name = module.replace(/^node:/, '');
    if (/^(fs\/promises|fs-extra|graceful-fs)$/.test(name)) return 'fs';
    if (name === 'child_process/promises') return 'child_process';
    return name;
}

/** `fs.promises.readFile` → `fs.readFile`. */
export function canonicalName(name: string): string {
    return name.replace(/^fs\.promises(\.|$)/, 'fs$1');
}

/** Text that makes a concatenated string SQL. */
export const SQL_TEXT = /\b(select\s[\s\S]*\sfrom|insert\s+into|update\s[\s\S]*\sset|delete\s+from|where)\b/i;
/** A URL or path start that fixes the origin: `https://host/`, `/path` (not `//`), `path/`. */
export const ORIGIN_FIXED = /^(?:[a-z][\w+.-]*:\/\/[^/?#]+[/?#]|\/[^/\\]|[\w-]+[/?#])/i;
