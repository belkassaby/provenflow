/**
 * Correctness bugs and unsafe uses of an API, found file by file:
 *
 *  - TypeScript and JavaScript on the syntax tree (bugs-typescript.ts), and with the type checker
 *    (typescript-issues.ts, which the front end reports as facts);
 *  - Python on its statements (bugs-python.ts).
 *
 * Each rule belongs to an entry of the catalogue (`practice`). The security rules are patterns of API
 * use: whether untrusted input reaches the call is not followed. Some rules have a mechanical fix
 * (`bugEdit`), which the quick fixes propose and verify like every other change.
 */
import type { FunctionFact, IssueFact } from '../ir.js';
import type { Finding, Severity } from '../models.js';
import type { Bug } from './bug.js';
import { pythonBugs } from './bugs-python.js';
import { TYPESCRIPT_FILES, typescriptBugs } from './bugs-typescript.js';
import { functionLabel } from './duplication.js';
import { innermostFunctions, uniqueEdit, type PracticeSource } from './practices.js';
import { tokenize } from './tokens.js';

interface BugRule {
    practice: string;
    severity: Severity;
    message: (code: string) => string;
    fix: string;
    /** What the automatic fix does, for the rules that have one. */
    autoFix?: string;
}

const AWAIT = 'await-every-promise';
const RECHECK = 'recheck-cancellation-after-await';
const SAFE_API = 'use-the-safe-api';
const TRAP = 'language-trap';
const COMPARISON = 'suspicious-comparison';
const DEAD = 'dead-code';
const CRASH = 'dead-programs-tell-no-lies';

/** The rules, by id. */
export const BUG_RULES: Record<string, BugRule> = {
    'commit-after-cancel': {
        practice: RECHECK,
        severity: 'warning',
        message: c => `\`${c}\` changes state after an await with no cancellation check since: the function checks for cancellation, so it can be cancelled while it waits, and a run cancelled during that wait still makes this change.`,
        fix: 'Check again right before the write (signal.throwIfAborted(), or return when signal.aborted), after the last await; when several writes belong together, collect them and apply them all after that check.'
    },
    'floating-promise': {
        practice: AWAIT,
        severity: 'warning',
        message: c => `\`${c}\` starts a promise that is neither awaited, returned nor given a rejection handler: if it fails nobody hears of it (an unhandled rejection), and the code after it runs before it is done.`,
        fix: 'Await it (or return it). If it really should run on its own, end it with .catch(...) handling the error, or prefix it with void and say why.'
    },
    'async-foreach': {
        practice: AWAIT,
        severity: 'warning',
        message: c => `forEach does not wait for the async callback of \`${c}\`: the loop ends at once, the callbacks run concurrently, and their rejections are unhandled.`,
        fix: 'Use for…of with await inside, or await Promise.all(items.map(async item => …)) to run them concurrently.'
    },
    'async-promise-executor': {
        practice: AWAIT,
        severity: 'warning',
        message: c => `The executor of \`${c}\` is async: an error thrown in it after an await is lost instead of rejecting the promise, which may then never settle.`,
        fix: 'Make the executor synchronous, or drop new Promise and write an async function that awaits directly.'
    },
    'for-in-array': {
        practice: TRAP,
        severity: 'warning',
        message: c => `\`${c}\` walks an array with for…in: it yields the indexes as strings, with any inherited enumerable properties, not the elements.`,
        fix: 'Use for…of for the elements, or for (const [i, x] of items.entries()) when the index is needed.'
    },
    'array-delete': {
        practice: TRAP,
        severity: 'warning',
        message: c => `\`${c}\` deletes an array element: it leaves a hole (undefined) and keeps the length, so later code sees an element that is not there.`,
        fix: 'Remove it with splice(index, 1), or build a new array with filter().'
    },
    'numeric-sort-without-comparator': {
        practice: TRAP,
        severity: 'warning',
        message: c => `\`${c}\` sorts numbers without a comparator: sort() compares them as strings, so 10 comes before 9.`,
        fix: 'Pass a comparator: sort((a, b) => a - b).'
    },
    'parseint-without-radix': {
        practice: TRAP,
        severity: 'info',
        message: c => `\`${c}\` has no radix: the base then follows the string ("0x10" parses as 16), which is rarely what is meant.`,
        fix: 'Pass the radix, parseInt(text, 10), or use Number(text).',
        autoFix: 'Adds the radix 10, where the argument is known to be read in base 10 already (a number, or a string whose start is not 0x).'
    },
    'mutable-default-argument': {
        practice: TRAP,
        severity: 'warning',
        message: c => `The default value \`${c}\` is created once, when the function is defined, and shared by every call: a change made to it in one call shows up in the next.`,
        fix: 'Default to None and create the value inside: if items is None: items = [].'
    },
    'fstring-without-placeholders': {
        practice: TRAP,
        severity: 'info',
        message: c => `\`${c}\` is an f-string without placeholders: either the values meant to be in it are missing, or the f prefix is noise.`,
        fix: 'Add the {placeholders} it was meant to have, or drop the f prefix.',
        autoFix: 'Drops the f prefix.'
    },
    'assert-on-tuple': {
        practice: TRAP,
        severity: 'error',
        message: c => `\`${c}\` asserts a tuple, which is never empty and so always true: the assertion can never fail.`,
        fix: 'Remove the parentheses: assert condition, "message".',
        autoFix: 'Removes the parentheses.'
    },
    'deprecated-buffer-constructor': {
        practice: SAFE_API,
        severity: 'warning',
        message: c => `\`${c}\` uses the deprecated Buffer constructor: new Buffer(size) can hand out uninitialised memory, and what it does depends on the argument's type.`,
        fix: 'Use Buffer.from(value) for data, or Buffer.alloc(size) for a zero-filled buffer.',
        autoFix: 'Replaces new Buffer with Buffer.alloc (a number) or Buffer.from (anything else).'
    },
    'string-timer': {
        practice: SAFE_API,
        severity: 'warning',
        message: c => `\`${c}\` passes code as a string: the timer evaluates it like eval, in the global scope, where no checker or bundler sees it.`,
        fix: 'Pass a function: setTimeout(() => tick(), delay).'
    },
    'insecure-random': {
        practice: SAFE_API,
        severity: 'warning',
        message: c => `\`${c}\` makes a secret (a token, password, salt or key, by its name) with a predictable generator: Math.random() and Python's random module are not cryptographically secure, and their output can be guessed.`,
        fix: "Use crypto.randomUUID() or crypto.getRandomValues() (crypto.randomBytes in Node), or Python's secrets module (secrets.token_urlsafe(), secrets.choice())."
    },
    'weak-password-hash': {
        practice: SAFE_API,
        severity: 'warning',
        message: c => `\`${c}\` hashes a password with MD5 or SHA-1: fast hashes like these are broken by brute force and lookup tables.`,
        fix: 'Use a password hashing function with a salt per password: scrypt or Argon2 (crypto.scrypt in Node, hashlib.scrypt or argon2-cffi in Python), or bcrypt.'
    },
    'tls-verification-disabled': {
        practice: SAFE_API,
        severity: 'warning',
        message: c => `\`${c}\` turns off TLS certificate verification: anyone on the network path can impersonate the server and read or change the traffic.`,
        fix: 'Keep verification on. For a private certificate authority, give its certificate instead (ca in Node, verify="/path/to/ca.pem" in requests).'
    },
    'unsafe-yaml-load': {
        practice: SAFE_API,
        severity: 'warning',
        message: c => `\`${c}\` loads YAML without a safe loader: a document can create arbitrary Python objects and run code.`,
        fix: 'Use yaml.safe_load(...), or pass Loader=yaml.SafeLoader.',
        autoFix: 'Calls yaml.safe_load (or safe_load_all) instead.'
    },
    'unsafe-deserialization': {
        practice: SAFE_API,
        severity: 'warning',
        message: c => `\`${c}\` deserializes with pickle or a library like it: loading data that comes from anywhere but this program runs whatever code the data holds.`,
        fix: 'Use a data-only format (JSON, or a schema-checked one) for anything that crosses a trust boundary; if pickle is needed, sign the data and check the signature before loading.'
    },
    'subprocess-shell': {
        practice: SAFE_API,
        severity: 'warning',
        message: c => `\`${c}\` runs the command through a shell (shell=True): any part of it built from data can inject further commands, and quoting is easy to get wrong.`,
        fix: 'Pass the command as a list of arguments, without shell=True (shlex.split for a fixed string).'
    },
    'insecure-temp-file': {
        practice: SAFE_API,
        severity: 'warning',
        message: c => `\`${c}\` uses tempfile.mktemp(): another process can take the name it returns before the file is created.`,
        fix: 'Use tempfile.mkstemp() or NamedTemporaryFile(), which create the file at once, or TemporaryDirectory().'
    },
    'naive-utc-datetime': {
        practice: SAFE_API,
        severity: 'info',
        message: c => `\`${c}\` uses utcnow() or utcfromtimestamp(), deprecated since Python 3.12: they return a naive datetime that other code takes for local time.`,
        fix: 'Use datetime.now(timezone.utc) or datetime.fromtimestamp(ts, timezone.utc), which carry their time zone.'
    },
    'redos-regex': {
        practice: SAFE_API,
        severity: 'warning',
        message: c => `The regular expression of \`${c}\` repeats a group of repeated parts, like (a+)+: on a near-match it backtracks exponentially, so one long input can hang the process (ReDoS).`,
        fix: "Make the repetition unambiguous: drop the inner or the outer quantifier, or give the group a part it must match once (a separator); bound the input's length."
    },
    'nan-comparison': {
        practice: COMPARISON,
        severity: 'warning',
        message: c => `\`${c}\` compares with NaN, which is equal to nothing, itself included: the test is always false (always true for !=).`,
        fix: 'Use Number.isNaN(x) (math.isnan(x) in Python).',
        autoFix: 'Replaces the comparison with Number.isNaN.'
    },
    'self-comparison': {
        practice: COMPARISON,
        severity: 'info',
        message: c => `\`${c}\` compares a value with itself: the result is fixed, or, for x !== x, a hidden test for NaN.`,
        fix: 'Compare with the value that was meant; to test for NaN, write Number.isNaN(x).',
        autoFix: 'Writes the NaN test it is as Number.isNaN (the same result), for review: if another operand was meant, compare with it instead.'
    },
    'loose-equality': {
        practice: COMPARISON,
        severity: 'info',
        message: c => `\`${c}\` compares with == against a value that coercion changes (0, '', '0', true, false, []): '' == 0 and '0' == false are both true.`,
        fix: 'Use === (or !==), converting explicitly when the types differ.',
        autoFix: 'Uses === (or !==).'
    },
    'invalid-typeof': {
        practice: COMPARISON,
        severity: 'error',
        message: c => `\`${c}\` compares typeof with a string it never returns: the test is always false.`,
        fix: "Compare with one of 'undefined', 'object', 'boolean', 'number', 'bigint', 'string', 'symbol' or 'function'."
    },
    'negated-instanceof': {
        practice: COMPARISON,
        severity: 'error',
        message: c => `\`${c}\` negates the left operand, not the test: !x instanceof T means (!x) instanceof T, which is always false (and !key in object looks for the key "true" or "false").`,
        fix: 'Put the test in parentheses: !(x instanceof T).',
        autoFix: 'Negates the whole test.'
    },
    'assignment-in-condition': {
        practice: COMPARISON,
        severity: 'warning',
        message: c => `\`${c}\` assigns in a condition: if a comparison was meant, the test is just the assigned value.`,
        fix: 'Compare with === if that was meant. If the assignment is intended, do it before the condition, or wrap it in a second pair of parentheses to say so.'
    },
    'literal-identity-comparison': {
        practice: COMPARISON,
        severity: 'warning',
        message: c => `\`${c}\` compares with a literal by identity (is): whether two equal strings or numbers are the same object depends on the interpreter, so the result can change between runs and versions.`,
        fix: 'Use == (or !=) to compare values.',
        autoFix: 'Uses == (or !=).'
    },
    'none-equality': {
        practice: COMPARISON,
        severity: 'info',
        message: c => `\`${c}\` compares with None using ==, which a class can redefine: is None is the test for None.`,
        fix: 'Use is None (or is not None).',
        autoFix: 'Uses is (or is not).'
    },
    'boolean-equality': {
        practice: COMPARISON,
        severity: 'info',
        message: c => `\`${c}\` compares with True or False using ==: it says the condition twice, and 1 == True is true.`,
        fix: 'Test the value itself (if done:, if not done:), or use is True when only the bool True may pass.'
    },
    'unreachable-code': {
        practice: DEAD,
        severity: 'warning',
        message: c => `Code after \`${c}\` can never run: control always leaves the block there.`,
        fix: 'Delete it, or move it before the statement that leaves if it was meant to run.',
        autoFix: 'Deletes the unreachable statements.'
    },
    'self-assignment': {
        practice: DEAD,
        severity: 'warning',
        message: c => `\`${c}\` assigns a value to itself: it does nothing, and usually another target or source was meant.`,
        fix: 'Assign what was meant (this.x = x?), or delete the statement.'
    },
    'duplicate-key': {
        practice: DEAD,
        severity: 'warning',
        message: c => `The key ${c} appears twice in one object literal: the first value is silently overwritten.`,
        fix: 'Remove one of them, or rename the one that was meant to be another key.'
    },
    'duplicate-case': {
        practice: DEAD,
        severity: 'warning',
        message: c => `\`${c}\` appears twice in one switch: the second can never be reached.`,
        fix: 'Remove the duplicate, or change it to the value it was meant to test.'
    },
    'identical-branches': {
        practice: DEAD,
        severity: 'warning',
        message: c => `Both branches of \`${c}\` are the same: the condition makes no difference.`,
        fix: 'Change the branch that was meant to differ, or drop the condition.'
    },
    'debugger-statement': {
        practice: DEAD,
        severity: 'warning',
        message: c => `\`${c}\` is a debugging leftover: it stops the program wherever a debugger is attached (or waits for input).`,
        fix: 'Delete it.',
        autoFix: 'Deletes the line.'
    },
    'switch-fall-through': {
        practice: 'assertive-programming',
        severity: 'warning',
        message: c => `\`${c}\` falls through into the next case without saying so: a forgotten break is the usual cause.`,
        fix: 'End the case with break (or return or throw). If falling through is intended, say so with a // falls through comment.'
    },
    'bare-except': {
        practice: CRASH,
        severity: 'warning',
        message: c => `\`${c}\` catches every exception, SystemExit and KeyboardInterrupt included: Ctrl+C and sys.exit() are swallowed along with the bugs.`,
        fix: 'Catch the exceptions you expect, or except Exception: at the widest.',
        autoFix: 'Catches Exception instead.'
    },
    'lost-error-cause': {
        practice: CRASH,
        severity: 'info',
        message: c => `\`${c}\` replaces the caught error without keeping it: its message and stack are lost (Python shows it as "during handling", not as the cause).`,
        fix: 'Pass the caught error as the cause: new Error(message, { cause: error }) in JavaScript, raise NewError(...) from error in Python.',
        autoFix: 'Passes the caught error as the cause.'
    },
    'return-in-finally': {
        practice: CRASH,
        severity: 'warning',
        message: c => `\`${c}\` returns from a finally block: it throws away any exception of the try or catch, and overrides their return value.`,
        fix: 'Move the return after the try statement; keep finally for cleanup.'
    },
    'builtin-shadowing': {
        practice: 'naming-things',
        severity: 'info',
        message: c => `The name \`${c}\` hides the built-in ${c}(): in this scope a later call to it gets the new value instead, or fails.`,
        fix: 'Rename it to say what it holds (items instead of list, total instead of sum).'
    }
};

const PYTHON_FILES = /\.py$/;

/** The bugs of one file, by its language; none for other languages. */
function bugsOf(file: string, text: string, tokens: PracticeSource['tokens']): Bug[] {
    if (TYPESCRIPT_FILES.test(file)) return typescriptBugs(file, text);
    if (PYTHON_FILES.test(file)) return pythonBugs(text, tokens);
    return [];
}

/** The findings of the bug rules in the sources, and of the issues the type checker found in them. */
export function bugFindings(sources: PracticeSource[], issues: IssueFact[], subjectOf: (file: string) => (line: number) => string): Finding[] {
    const findings: Finding[] = [];
    const files = new Set(sources.map(s => s.file));
    for (const source of sources) {
        const subject = subjectOf(source.file);
        for (const bug of bugsOf(source.file, source.text, source.tokens)) findings.push(bugFinding(bug, source.file, subject(bug.line)));
    }
    for (const issue of issues) {
        if (files.has(issue.loc.file)) findings.push(bugFinding({ rule: issue.rule, line: issue.loc.line, code: issue.text }, issue.loc.file, subjectOf(issue.loc.file)(issue.loc.line)));
    }
    return findings;
}

function bugFinding(bug: Bug, file: string, subject: string): Finding {
    const rule = BUG_RULES[bug.rule];
    return {
        rule: bug.rule,
        category: 'practice',
        severity: rule.severity,
        source: 'analysis',
        practice: rule.practice,
        subject,
        message: rule.message(bug.code),
        fix: rule.fix,
        loc: { file, line: bug.line },
        ...(bug.endLine && bug.endLine > bug.line ? { endLine: bug.endLine } : {})
    };
}

/** The rules with an automatic fix. */
export const FIXABLE_BUGS = Object.keys(BUG_RULES).filter(r => BUG_RULES[r].autoFix);

/** The automatic fix of a bug finding, found again in the file's text: a search/replace edit and what it does. */
export function bugEdit(f: Finding, text: string): { search: string; replace: string; explanation: string } | undefined {
    const rule = BUG_RULES[f.rule];
    if (!rule?.autoFix || !f.loc) return undefined;
    const bug = bugsOf(f.loc.file, text, tokenize(text, f.loc.file)).find(b => b.rule === f.rule && b.line === f.loc!.line && b.edit);
    const edit = bug?.edit && uniqueEdit(text, bug.edit.start, bug.edit.end, bug.edit.replacement);
    return edit ? { ...edit, explanation: `${rule.autoFix} (${rule.fix})` } : undefined;
}

/** The subject of a finding at a line of a file: the innermost function around it, or the file. */
export function subjectsBy(functions: FunctionFact[]): (file: string) => (line: number) => string {
    const byFile = new Map<string, FunctionFact[]>();
    for (const f of functions) byFile.set(f.loc.file, [...(byFile.get(f.loc.file) ?? []), f]);
    const cache = new Map<string, Map<number, FunctionFact>>();
    return file => {
        if (!cache.has(file)) cache.set(file, innermostFunctions(byFile.get(file) ?? []));
        const owner = cache.get(file)!;
        return line => (owner.has(line) ? functionLabel(owner.get(line)!) : file);
    };
}
