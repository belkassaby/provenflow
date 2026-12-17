/**
 * Semgrep and CodeQL report every assignment to `innerHTML` (and `outerHTML`, `insertAdjacentHTML`,
 * `document.write`) whose value is not a literal. When the value can only be the code's own text, a
 * constant of the module or of a module it imports, nothing from outside reaches the markup and the
 * finding is dropped: `el.innerHTML = MODEL_INFO[id] ?? ''`, with `MODEL_INFO` an object of literal
 * strings, needs no review comment.
 */
import { dirname, join, normalize } from 'node:path';
import ts from 'typescript';
import { bindingNames } from './typescript-util.js';
import type { Finding } from './models.js';

/** Rule ids of Semgrep and CodeQL about markup written from a value. */
const HTML_SINK_RULE = /inner-?html|outer-?html|insert-?adjacent-?html|document-?write|xss/i;
const HTML_SINK = /\.(?:innerHTML|outerHTML)\s*[+]?=|\.insertAdjacentHTML\s*\(|\bdocument\.write(?:ln)?\s*\(/;
const MAX_DEPTH = 8;

type ReadFile = (file: string) => string | undefined;

/** The findings without the markup sinks (of Semgrep and CodeQL) whose value is a constant of the code. */
export function withoutConstantHtml(findings: Finding[], readFile: ReadFile): Finding[] {
    const files = new Map<string, ts.SourceFile | undefined>();
    const parse = (file: string) => {
        if (!files.has(file)) {
            const text = /\.(?:[mc]?[jt]sx?)$/.test(file) ? readFile(file) : undefined;
            files.set(file, text === undefined ? undefined : ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
        }
        return files.get(file);
    };
    return findings.filter(f => !(isMarkupFinding(f) && constantSink(f.loc!.file, f.loc!.line, parse)));
}

function isMarkupFinding(f: Finding): boolean {
    return (f.source === 'semgrep' || f.source === 'codeql') && !!f.loc && HTML_SINK_RULE.test(f.rule);
}

/** Every markup sink on the line writes a constant value (and there is at least one). */
function constantSink(file: string, line: number, parse: (file: string) => ts.SourceFile | undefined): boolean {
    const sf = parse(file);
    if (!sf || !HTML_SINK.test(sf.text.split('\n')[line - 1] ?? '')) return false;
    const values = sinkValues(sf, line);
    const resolver = new ConstantResolver(file, parse);
    return values.length > 0 && values.every(v => resolver.isConstant(v, 0));
}

/** The values written as markup by the sinks that start on `line`. */
function sinkValues(sf: ts.SourceFile, line: number): ts.Expression[] {
    const values: ts.Expression[] = [];
    const visit = (n: ts.Node): void => {
        const value = sinkValue(n);
        if (value && sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 === line) values.push(value);
        ts.forEachChild(n, visit);
    };
    visit(sf);
    return values;
}

function sinkValue(n: ts.Node): ts.Expression | undefined {
    if (ts.isBinaryExpression(n) && ts.isPropertyAccessExpression(n.left) && /^(?:innerHTML|outerHTML)$/.test(n.left.name.text)) {
        const op = n.operatorToken.kind;
        return op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.PlusEqualsToken ? n.right : undefined;
    }
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return undefined;
    const name = n.expression.name.text;
    if (name === 'insertAdjacentHTML') return n.arguments[1];
    if ((name === 'write' || name === 'writeln') && n.expression.expression.getText() === 'document') return n.arguments[0];
    return undefined;
}

/** Whether an expression can only be the code's own constant text (or undefined, a number, a boolean). */
class ConstantResolver {
    constructor(
        private readonly file: string,
        private readonly parse: (file: string) => ts.SourceFile | undefined
    ) {}

    isConstant(e: ts.Expression, depth: number): boolean {
        if (depth > MAX_DEPTH) return false;
        if (isLiteral(e)) return true;
        if (ts.isIdentifier(e)) return this.isConstantName(e, depth + 1);
        const parts = constantParts(e);
        return parts !== undefined && parts.every(p => this.isConstant(p, depth + 1));
    }

    /** A `const` of the function or the module with a constant value, or one imported from a module of the project. */
    private isConstantName(id: ts.Identifier, depth: number): boolean {
        if (id.text === 'undefined') return true;
        const local = localBinding(id);
        if (local) return local !== 'other' && !!local.initializer && this.isConstant(local.initializer, depth);
        const imported = importedName(id);
        const target = imported && this.resolve(imported.module);
        const sf = target ? this.parse(target) : undefined;
        const exported = sf ? exportedConst(sf, imported!.name) : undefined;
        return !!exported?.initializer && new ConstantResolver(target!, this.parse).isConstant(exported.initializer, depth);
    }

    /** The file of a relative import (`./model-info` → `src/model-info.ts`). */
    private resolve(module: string): string | undefined {
        if (!module.startsWith('.')) return undefined;
        const base = normalize(join(dirname(this.file), module)).replace(/\.js$/, '');
        return [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}.js`].find(f => this.parse(f));
    }
}

/**
 * The parts an expression is constant when all of them are; undefined when it is not made of parts
 * that way (a call, `this`, a parameter's property). Any key of a constant table gives one of its
 * constants (or undefined), and a conditional gives one of its branches.
 */
function constantParts(e: ts.Expression): ts.Expression[] | undefined {
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) return [e.expression];
    if (ts.isTemplateExpression(e)) return e.templateSpans.map(s => s.expression);
    if (ts.isConditionalExpression(e)) return [e.whenTrue, e.whenFalse];
    if (ts.isBinaryExpression(e)) return isJoining(e.operatorToken.kind) ? [e.left, e.right] : undefined;
    if (ts.isElementAccessExpression(e) || ts.isPropertyAccessExpression(e)) return [e.expression];
    if (ts.isArrayLiteralExpression(e)) return [...e.elements];
    if (ts.isObjectLiteralExpression(e)) return e.properties.every(ts.isPropertyAssignment) ? e.properties.map(p => (p as ts.PropertyAssignment).initializer) : undefined;
    return undefined;
}

function isLiteral(e: ts.Expression): boolean {
    return (
        ts.isStringLiteral(e) ||
        ts.isNoSubstitutionTemplateLiteral(e) ||
        ts.isNumericLiteral(e) ||
        e.kind === ts.SyntaxKind.TrueKeyword ||
        e.kind === ts.SyntaxKind.FalseKeyword ||
        e.kind === ts.SyntaxKind.NullKeyword
    );
}

function isJoining(op: ts.SyntaxKind): boolean {
    return op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken;
}

/**
 * The declaration a name refers to, in the scopes around it up to the module: its `const`, 'other'
 * when it is a parameter, a `let`, a loop or catch variable, undefined when the file does not declare it.
 */
function localBinding(id: ts.Identifier): ts.VariableDeclaration | 'other' | undefined {
    for (let scope: ts.Node | undefined = id.parent; scope; scope = scope.parent) {
        if (bindsOtherwise(scope, id.text)) return 'other';
        if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
        for (const statement of scope.statements) {
            if (!ts.isVariableStatement(statement)) continue;
            const declared = statement.declarationList.declarations.some(d => ts.isIdentifier(d.name) && d.name.text === id.text);
            if (declared) return constNamed(statement, id.text) ?? 'other';
        }
    }
    return undefined;
}

/** The scope binds the name as a parameter, a loop variable or a caught error. */
function bindsOtherwise(scope: ts.Node, name: string): boolean {
    if (ts.isFunctionLike(scope)) return scope.parameters.some(p => bindingNames(p.name).includes(name));
    if (ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) {
        const init = scope.initializer;
        return !!init && ts.isVariableDeclarationList(init) && init.declarations.some(d => bindingNames(d.name).includes(name));
    }
    if (ts.isCatchClause(scope)) return !!scope.variableDeclaration && bindingNames(scope.variableDeclaration.name).includes(name);
    return false;
}

function constNamed(statement: ts.VariableStatement, name: string): ts.VariableDeclaration | undefined {
    if (!(statement.declarationList.flags & ts.NodeFlags.Const)) return undefined;
    return statement.declarationList.declarations.find(d => ts.isIdentifier(d.name) && d.name.text === name);
}

function exportedConst(sf: ts.SourceFile, name: string): ts.VariableDeclaration | undefined {
    for (const statement of sf.statements) {
        if (!ts.isVariableStatement(statement) || !statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
        const found = constNamed(statement, name);
        if (found) return found;
    }
    return undefined;
}

/** `import { MODEL_INFO } from '../model-info'` (or `{ X as Y }`): the module and the exported name. */
function importedName(id: ts.Identifier): { module: string; name: string } | undefined {
    for (const statement of id.getSourceFile().statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const bindings = statement.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings)) continue;
        const spec = bindings.elements.find(e => e.name.text === id.text);
        if (spec) return { module: statement.moduleSpecifier.text, name: (spec.propertyName ?? spec.name).text };
    }
    return undefined;
}
