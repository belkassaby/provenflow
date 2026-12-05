/**
 * SPDX licence expressions ("MIT OR Apache-2.0", "(GPL-2.0-only WITH Classpath-exception-2.0) AND
 * BSD-3-Clause") checked against a policy of denied and allowed licences, given as SPDX ids or globs.
 * An OR is accepted when one of its sides is (the user may choose that licence), an AND when every
 * side is. Operators are read without case, as older package metadata writes "mit or apache-2.0".
 */

export type LicenceExpression = { op: 'OR' | 'AND'; parts: LicenceExpression[] } | { id: string; exception?: string };

export interface LicenceRules {
    deny?: string[];
    allow?: string[];
}

/** The expression, or undefined when the text is not one (free text, "SEE LICENSE IN ..."). */
export function parseLicence(text: string): LicenceExpression | undefined {
    const tokens = text.match(/\(|\)|[^\s()]+/g) ?? [];
    if (tokens.length === 0) return undefined;
    const parser = new ExpressionParser(tokens);
    const expr = parser.or();
    return expr && parser.done() ? expr : undefined;
}

/** Recursive descent over the tokens: or := and (OR and)*; and := with (AND with)*; with := atom (WITH id)?. */
class ExpressionParser {
    private at = 0;

    constructor(private readonly tokens: string[]) {}

    done(): boolean {
        return this.at === this.tokens.length;
    }

    or(): LicenceExpression | undefined {
        return this.list('OR', () => this.and());
    }

    private and(): LicenceExpression | undefined {
        return this.list('AND', () => this.with());
    }

    private list(op: 'OR' | 'AND', item: () => LicenceExpression | undefined): LicenceExpression | undefined {
        const parts = [item()];
        while (this.peek() === op) {
            this.at++;
            parts.push(item());
        }
        if (parts.some(p => !p)) return undefined;
        return parts.length === 1 ? parts[0] : { op, parts: parts as LicenceExpression[] };
    }

    private with(): LicenceExpression | undefined {
        const atom = this.atom();
        if (!atom || this.peek() !== 'WITH') return atom;
        this.at++;
        const exception = this.id();
        return exception && 'id' in atom ? { id: atom.id, exception } : undefined;
    }

    private atom(): LicenceExpression | undefined {
        if (this.tokens[this.at] !== '(') {
            const id = this.id();
            return id ? { id } : undefined;
        }
        this.at++;
        const inner = this.or();
        if (this.tokens[this.at] !== ')') return undefined;
        this.at++;
        return inner;
    }

    private id(): string | undefined {
        const token = this.tokens[this.at];
        if (!token || token === '(' || token === ')' || ['OR', 'AND', 'WITH'].includes(token.toUpperCase()) || !/^[A-Za-z0-9.+:-]+$/.test(token)) return undefined;
        this.at++;
        return token;
    }

    private peek(): string | undefined {
        return this.tokens[this.at]?.toUpperCase();
    }
}

/** A licence id glob (`*` for any text), without case. */
function globMatches(glob: string, id: string): boolean {
    const re = glob
        .split('*')
        .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
    return new RegExp(`^${re}$`, 'i').test(id);
}

function firstMatch(globs: string[] | undefined, ids: string[]): string | undefined {
    return globs?.find(g => ids.some(id => globMatches(g, id)));
}

/** Why a single licence is not accepted, or undefined when it is. An allow entry naming the exception overrides a deny of the licence alone. */
function leafRejection(leaf: { id: string; exception?: string }, rules: LicenceRules): string | undefined {
    const full = leaf.exception ? `${leaf.id} WITH ${leaf.exception}` : leaf.id;
    if (leaf.exception && firstMatch(rules.allow, [full])) return undefined;
    // The deprecated "GPL-2.0+" is also its licence without the "or later".
    const ids = [...new Set([leaf.id, leaf.id.replace(/\+$/, ''), full])];
    const denied = firstMatch(rules.deny, ids);
    if (denied) return `${full} is denied${denied.toLowerCase() === full.toLowerCase() ? '' : ` ("${denied}")`}`;
    if (rules.allow && !firstMatch(rules.allow, ids)) return `${full} is not allowed`;
    return undefined;
}

/** Why the expression is not accepted (one reason per licence that fails), or [] when it is. */
export function licenceRejections(expr: LicenceExpression, rules: LicenceRules): string[] {
    if ('id' in expr) {
        const reason = leafRejection(expr, rules);
        return reason ? [reason] : [];
    }
    const reasons = expr.parts.map(p => licenceRejections(p, rules));
    const accepted = expr.op === 'OR' ? reasons.some(r => r.length === 0) : reasons.every(r => r.length === 0);
    return accepted ? [] : reasons.flat();
}
