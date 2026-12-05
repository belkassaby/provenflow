/**
 * First-party taint analysis of TypeScript and JavaScript: untrusted data (Express requests, the
 * command line) followed to the sinks where it does harm (shell commands, eval, SQL, file paths,
 * HTML responses, redirects, deserialisation, outgoing requests), unless a sanitiser or an allow-list
 * check stops it. One file at a time and without the type checker, so it is fast enough for every run:
 * - inside a function, assignments, concatenations, templates, destructuring and members carry the
 *   data; branches are followed separately and joined;
 * - across the functions of the file, each function gets a summary (which parameters reach which
 *   sinks, which ones its result carries), applied where it is called.
 * Data does not flow across files.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import type { Location, TaintFlowFact, TaintKind, TaintStepFact } from './ir.js';
import { TaintExpressions, type PendingSink, type Scope, type TaintHost } from './typescript-taint-expressions.js';
import { SOURCE_DECORATORS } from './typescript-taint-specs.js';
import { appendStep, guardOf, importsOf, joinSteps, mergeEnvs, terminates, union, type Env, type Flow, type Value } from './typescript-taint-values.js';

interface Summary {
    returns: Value;
    sinks: PendingSink[];
}

const NO_SUMMARY: Summary = { returns: [], sinks: [] };
/** Larger files are generated or bundled code. */
const MAX_SCRIPT_BYTES = 1_000_000;

/** The flows of untrusted data to sinks in one parsed file. */
export function taintFlowsOf(sf: ts.SourceFile, file: string): TaintFlowFact[] {
    const analysis = new FileTaint(sf, file);
    analysis.run();
    return analysis.flows;
}

/** The flows of JavaScript files, which the type-checked front end does not read. */
export function scriptTaintFlows(root: string, files: string[], read: (file: string) => string | undefined = f => readFileSync(join(root, f), 'utf8')): TaintFlowFact[] {
    return files.flatMap(file => {
        const text = read(file);
        if (text === undefined || text.length > MAX_SCRIPT_BYTES) return [];
        const kind = /\.jsx$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
        return taintFlowsOf(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind), file);
    });
}

class FileTaint implements TaintHost {
    readonly flows: TaintFlowFact[] = [];
    readonly imports: Map<string, string>;
    private readonly reported = new Set<string>();
    private readonly functions = new Map<string, ts.FunctionLikeDeclaration>();
    private readonly names = new Map<ts.Node, string>();
    private readonly owners = new Map<ts.Node, string>();
    private readonly summaries = new Map<ts.Node, Summary | 'busy'>();
    private readonly lines: string[];
    private readonly expressions: TaintExpressions;

    constructor(
        private readonly sf: ts.SourceFile,
        private readonly file: string
    ) {
        this.imports = importsOf(sf);
        this.lines = sf.text.split('\n');
        this.expressions = new TaintExpressions(this);
    }

    run(): void {
        this.collect(this.sf);
        this.walkStatements(this.sf.statements, new Map(), { name: '<module>', sinks: [], returns: [] });
        for (const fn of this.names.keys()) this.summaryOf(fn as ts.FunctionLikeDeclaration);
    }

    /** Functions that have a name in the file: declarations, `const f = () => ...`, methods (`Class.m`). */
    private collect(node: ts.Node): void {
        if (ts.isFunctionDeclaration(node) && node.name && node.body) this.register(node.name.text, node);
        else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) this.register(node.name.text, node.initializer);
        else if (ts.isClassLike(node) && node.name) for (const member of node.members) this.registerMember(node.name.text, member);
        ts.forEachChild(node, child => this.collect(child));
    }

    private registerMember(owner: string, member: ts.ClassElement): void {
        const fn = ts.isPropertyDeclaration(member) && member.initializer && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer)) ? member.initializer : member;
        if (!(ts.isMethodDeclaration(fn) || ts.isConstructorDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || !fn.body) return;
        const name = ts.isConstructorDeclaration(fn) ? 'constructor' : member.name && (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name)) ? member.name.text : undefined;
        if (!name) return;
        this.register(`${owner}.${name}`, fn);
        this.owners.set(fn, owner);
    }

    private register(name: string, fn: ts.FunctionLikeDeclaration): void {
        if (!this.functions.has(name)) this.functions.set(name, fn);
        this.names.set(fn, name);
    }

    isNamed(fn: ts.Node): boolean {
        return this.names.has(fn);
    }

    /** What a function does with its parameters: computed once, with each parameter as a symbolic source. */
    private summaryOf(fn: ts.FunctionLikeDeclaration): Summary {
        const known = this.summaries.get(fn);
        if (known) return known === 'busy' ? NO_SUMMARY : known;
        this.summaries.set(fn, 'busy');
        const scope: Scope = { name: this.names.get(fn) ?? 'anonymous', sinks: [], returns: [], owner: this.owners.get(fn) };
        const env: Env = new Map();
        fn.parameters.forEach((p, i) => this.bindParameter(p, i, env));
        this.walkBody(fn, env, scope);
        const summary = { returns: scope.returns, sinks: scope.sinks };
        this.summaries.set(fn, summary);
        return summary;
    }

    private bindParameter(p: ts.ParameterDeclaration, index: number, env: Env): void {
        const decorator = ts.getDecorators(p)?.map(d => (ts.isCallExpression(d.expression) ? d.expression.expression.getText(this.sf) : '')).find(n => SOURCE_DECORATORS.test(n));
        const origin = decorator ? `@${decorator}()` : index;
        this.bind(p.name, [{ origin, steps: [], clean: [], str: decorator ? true : undefined }], env, p);
    }

    inline(fn: ts.FunctionLikeDeclaration, env: Env, scope: Scope, name: string): void {
        const inner: Env = new Map(env);
        for (const p of fn.parameters) this.bind(p.name, [], inner, p);
        this.walkBody(fn, inner, { ...scope, name, returns: [] });
    }

    private walkBody(fn: ts.FunctionLikeDeclaration, env: Env, scope: Scope): void {
        if (!fn.body) return;
        if (ts.isBlock(fn.body)) this.walkStatements(fn.body.statements, env, scope);
        else scope.returns = union(scope.returns, this.expressions.eval(fn.body, env, scope));
    }

    private walkStatements(statements: readonly ts.Statement[], env: Env, scope: Scope): void {
        for (const s of statements) this.walkStatement(s, env, scope);
    }

    private walkStatement(s: ts.Statement, env: Env, scope: Scope): void {
        if (ts.isVariableStatement(s)) this.declare(s.declarationList, env, scope);
        else if (ts.isExpressionStatement(s) || ts.isThrowStatement(s)) this.expressions.eval(s.expression, env, scope);
        else if (ts.isReturnStatement(s)) scope.returns = union(scope.returns, s.expression ? this.expressions.eval(s.expression, env, scope) : []);
        else if (ts.isIfStatement(s)) this.walkIf(s, env, scope);
        else if (ts.isBlock(s)) this.walkStatements(s.statements, env, scope);
        else if (ts.isIterationStatement(s, false)) this.walkLoop(s, env, scope);
        else if (ts.isTryStatement(s)) this.walkTry(s, env, scope);
        else if (ts.isSwitchStatement(s)) this.walkSwitch(s, env, scope);
        else if (ts.isLabeledStatement(s)) this.walkStatement(s.statement, env, scope);
        else if (ts.isExportAssignment(s)) this.expressions.eval(s.expression, env, scope);
    }

    private declare(list: ts.VariableDeclarationList, env: Env, scope: Scope): void {
        for (const d of list.declarations) {
            if (!d.initializer || this.isNamed(d.initializer)) continue;
            this.bind(d.name, this.expressions.eval(d.initializer, env, scope), env, d);
        }
    }

    /** A variable (or the names of a destructuring) bound to a value. */
    private bind(name: ts.BindingName, value: Value, env: Env, at: ts.Node): void {
        if (ts.isIdentifier(name)) {
            env.set(name.text, value.map(f => ({ ...f, steps: appendStep(f.steps, this.step(at, name.text)) })));
            return;
        }
        const member = value.map(f => ({ ...f, str: true }));
        for (const el of name.elements) if (ts.isBindingElement(el)) this.bind(el.name, member, env, el);
    }

    private walkIf(s: ts.IfStatement, env: Env, scope: Scope): void {
        this.expressions.eval(s.expression, env, scope);
        const guard = guardOf(s.expression);
        const yes: Env = new Map(env);
        const no: Env = new Map(env);
        if (guard) (guard.positive ? yes : no).set(guard.name, []);
        this.walkStatement(s.thenStatement, yes, scope);
        if (s.elseStatement) this.walkStatement(s.elseStatement, no, scope);
        const live = [...(terminates(s.thenStatement) ? [] : [yes]), ...(terminates(s.elseStatement) ? [] : [no])];
        this.replaceEnv(env, live.length ? live : [yes, no]);
    }

    /** Loops: the body once, after the loop variable is bound to the items. */
    private walkLoop(s: ts.IterationStatement, env: Env, scope: Scope): void {
        if (ts.isForOfStatement(s) || ts.isForInStatement(s)) this.bindItems(s, env, scope);
        else if (ts.isForStatement(s)) {
            for (const e of [s.initializer, s.condition, s.incrementor]) {
                if (e && ts.isVariableDeclarationList(e)) this.declare(e, env, scope);
                else if (e) this.expressions.eval(e, env, scope);
            }
        } else if (ts.isWhileStatement(s) || ts.isDoStatement(s)) this.expressions.eval(s.expression, env, scope);
        this.walkStatement(s.statement, env, scope);
    }

    private bindItems(s: ts.ForOfStatement | ts.ForInStatement, env: Env, scope: Scope): void {
        const items = this.expressions.eval(s.expression, env, scope).map(f => ({ ...f, str: true }));
        if (ts.isVariableDeclarationList(s.initializer)) for (const d of s.initializer.declarations) this.bind(d.name, items, env, d);
        else this.expressions.store(s.initializer, items, env, scope);
    }

    private walkTry(s: ts.TryStatement, env: Env, scope: Scope): void {
        this.walkStatements(s.tryBlock.statements, env, scope);
        if (s.catchClause) {
            if (s.catchClause.variableDeclaration) this.bind(s.catchClause.variableDeclaration.name, [], env, s.catchClause);
            this.walkStatements(s.catchClause.block.statements, env, scope);
        }
        if (s.finallyBlock) this.walkStatements(s.finallyBlock.statements, env, scope);
    }

    private walkSwitch(s: ts.SwitchStatement, env: Env, scope: Scope): void {
        this.expressions.eval(s.expression, env, scope);
        const branches = s.caseBlock.clauses.map(clause => {
            const branch: Env = new Map(env);
            this.walkStatements(clause.statements, branch, scope);
            return branch;
        });
        this.replaceEnv(env, [new Map(env), ...branches]);
    }

    /** `env` becomes what holds after any of the branches. */
    private replaceEnv(env: Env, branches: Env[]): void {
        const merged = mergeEnvs(branches);
        env.clear();
        for (const [name, value] of merged) env.set(name, value);
    }

    callLocal(call: ts.CallExpression, args: Value[], scope: Scope): Value | undefined {
        const callee = call.expression;
        const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword && scope.owner ? `${scope.owner}.${callee.name.text}` : undefined;
        const fn = name === undefined ? undefined : this.functions.get(name);
        if (!fn) return undefined;
        const summary = this.summaryOf(fn);
        const callStep = this.step(call, `${name}()`);
        for (const sink of summary.sinks) for (const flow of args[sink.param] ?? []) this.reachThrough(flow, sink, callStep, scope);
        return union(...summary.returns.map(r => this.returned(r, args, callStep)));
    }

    /** A caller's data reaching a sink inside the function it calls. */
    private reachThrough(flow: Flow, sink: PendingSink, callStep: TaintStepFact, scope: Scope): void {
        if (flow.clean.includes(sink.kind)) return;
        const steps = joinSteps(appendStep(flow.steps, callStep), sink.steps);
        if (typeof flow.origin === 'number') scope.sinks.push({ ...sink, param: flow.origin, steps });
        else this.report({ kind: sink.kind, source: flow.origin, sink: sink.sink, function: sink.function, loc: this.loc(sink.node), steps });
    }

    /** A flow of a function's result, at a call: from a parameter, it is the argument's data. */
    private returned(r: Flow, args: Value[], callStep: TaintStepFact): Value {
        if (typeof r.origin !== 'number') return [{ ...r, steps: appendStep(r.steps, callStep) }];
        return (args[r.origin] ?? []).map(f => ({
            ...f,
            steps: joinSteps(appendStep(f.steps, callStep), r.steps),
            clean: [...new Set([...f.clean, ...r.clean])],
            str: r.str ?? f.str,
            pathOnly: r.pathOnly ?? f.pathOnly,
            sql: !!(r.sql || f.sql)
        }));
    }

    reach(flow: Flow, kind: TaintKind, sink: string, node: ts.Node, scope: Scope): void {
        if (flow.clean.includes(kind)) return;
        const steps = appendStep(flow.steps, this.step(node, sink));
        if (typeof flow.origin === 'number') scope.sinks.push({ param: flow.origin, kind, sink, function: scope.name, node, steps });
        else this.report({ kind, source: flow.origin, sink, function: scope.name, loc: this.loc(node), steps });
    }

    private report(flow: TaintFlowFact): void {
        const key = `${flow.kind}:${flow.loc.line}:${flow.sink}`;
        if (this.reported.has(key)) return;
        this.reported.add(key);
        this.flows.push(flow);
    }

    step(node: ts.Node, value: string): TaintStepFact {
        const loc = this.loc(node);
        return { loc, text: (this.lines[loc.line - 1] ?? '').trim().slice(0, 160), value };
    }

    private loc(node: ts.Node): Location {
        return { file: this.file, line: this.sf.getLineAndCharacterOfPosition(node.getStart(this.sf)).line + 1 };
    }
}
