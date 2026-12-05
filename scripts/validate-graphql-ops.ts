/**
 * Check every GraphQL operation this MCP server sends against the vendored
 * lacylights-go schema (npm run validate:graphql).
 *
 * How it works:
 * 1. Read every TypeScript or JavaScript file under src/ (.ts .tsx .mts .cts
 *    .js .jsx .mjs .cjs; not .d.ts/.d.mts/.d.cts, not src/generated/) with
 *    the TypeScript parser. Symbolic links are followed.
 * 2. Find template strings that start with query, mutation, subscription or
 *    fragment. The start is tested after filling in the ${...} pieces that can
 *    be worked out, up to the first one that cannot. A template with a
 *    ${...} piece also counts when any line after its first line (before or
 *    after the piece) starts a named operation.
 * 3. Fill in each ${...} piece only when its text can be proven: string
 *    constants found by normal scope rules, let variables that are never
 *    written again, number and true/false literals, both sides of a ? :
 *    choice, and + when one side is a string. Anything else is reported as
 *    UNRESOLVED (an error, never a skip). Every operation in a file with no
 *    import or export is UNRESOLVED too: other files can change its names.
 * 4. Check each resulting document with graphql-js parse + validate.
 *
 * Usage: npm run validate:graphql [-- --schema <path>]
 * Without --schema the vendored schema is used and schema/SOURCE's sha256 is
 * checked against it first. Exit codes: 0 ok, 1 problems found, 2 bad args.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import {
  buildSchema,
  GraphQLError,
  GraphQLSchema,
  Kind,
  KnownFragmentNamesRule,
  NoUnusedFragmentsRule,
  parse,
  specifiedRules,
  validate,
} from 'graphql';

/** One operation template found in a source file, with its filled-in texts. */
export interface ExtractedOperation {
  /** Path as passed in (runValidation passes repo-relative paths). */
  file: string;
  /** 1-based line of the template's opening backtick. */
  line: number;
  /** Every fully resolved document text (length >= 1 when resolved). */
  variants: string[];
  /** Set (and variants = []) when an interpolation can't be resolved: the expression's source text. */
  unresolved?: string;
  /** True when it is unresolved only because it has more than MAX_VARIANTS variants. */
  tooManyVariants?: boolean;
}

/** Parsed contents of schema/SOURCE: where the pinned schema came from. */
export interface SchemaSource {
  repo: string;
  path: string;
  tag: string;
  commit: string;
  sha256: string;
}

/** Outcome of runValidation: exit code, output lines and counts. */
export interface RunResult {
  exitCode: number;
  lines: string[];
  operationCount: number;
  documentCount: number;
  invalidCount: number;
  unresolvedCount: number;
}

/**
 * A template head that starts an operation (comments before it are allowed).
 * Like GraphQL, commas count as spaces, and a # comment ends at \n, \r\n or a
 * lone \r. Each line break can match only one way (`\r(?!\n)`): if `\r\n` could
 * also match as `\r` plus a space, a failed match would retry every mix, and
 * time doubles with each comment line.
 */
const START = /^[\s,]*(?:#[^\n\r]*(?:\r\n|\r(?!\n)|\n)[\s,]*)*(query|mutation|subscription|fragment)\b/;
/**
 * A line that starts a named operation, anywhere after the first line of a
 * template with a ${...} piece (before or after the piece). It needs a real
 * line break (\n or \r) first: text right after a ${...} on the same line
 * (`${n} query failed`) is not the start of a line. Commas count as spaces.
 */
const LATER_START = /[\n\r][\s,]*(query|mutation|subscription|fragment)\s+[_A-Za-z]/;
/**
 * Stands in for a ${...} piece that cannot be worked out when looking for a
 * later operation line. It is not a line break, space, comma or letter, so it
 * never starts a line and never begins an operation name.
 */
const PLACEHOLDER = '\u0000';
/** Safety cap so many conditionals in one operation can't explode; over it is UNRESOLVED. */
const MAX_VARIANTS = 1024;
/** Files under src/ that can hold operations, and declaration files to skip. */
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
/** Extensions that make a file a module even with no import or export. */
const MODULE_EXT = /\.(?:mts|cts|mjs|cjs)$/;
const DECLARATION_EXT = /\.d\.(?:ts|mts|cts)$/;

const SCHEMA_REL = 'schema/lacylights-go.graphql';
const SOURCE_REL = 'schema/SOURCE';
const SOURCE_KEYS: (keyof SchemaSource)[] = ['repo', 'path', 'tag', 'commit', 'sha256'];

/** Internal marker: the expression's value could not be proven. */
const UNRESOLVED = null;
type Resolved = string[] | typeof UNRESOLVED;

/** One possible value: the text a template would show, and whether it is a string. */
interface Piece {
  text: string;
  isString: boolean;
}
type Typed = Piece[] | typeof UNRESOLVED;

type Binding =
  | { kind: 'none' }
  | { kind: 'unresolved' }
  | { kind: 'const' | 'let'; decl: ts.VariableDeclaration; scope: ts.Node };

/** Names declared somewhere in a binding name (simple identifier or pattern). */
function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  const out: string[] = [];
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) out.push(...bindingNames(element.name));
  }
  return out;
}

/** 'const', 'let' or 'other' (var, using, await using). */
function declarationKind(list: ts.VariableDeclarationList): 'const' | 'let' | 'other' {
  const scoped = list.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using);
  if (scoped === ts.NodeFlags.Const) return 'const';
  if (scoped === ts.NodeFlags.Let) return 'let';
  return 'other';
}

/** Look for a binding of `name` among a scope's direct statements. */
function bindingInStatements(
  statements: readonly ts.Statement[],
  name: string,
  scope: ts.Node,
  isSourceFile: boolean,
): Binding {
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) {
      const list = statement.declarationList;
      for (const decl of list.declarations) {
        if (ts.isIdentifier(decl.name)) {
          if (decl.name.text !== name) continue;
          const kind = declarationKind(list);
          if (kind === 'other') return { kind: 'unresolved' };
          // `declare const X = ...` emits no code: at run time X is some other
          // global, not this value. (A `declare` block cannot hold a template
          // with `${...}`, and a plain block merged with one is already unresolved.)
          if (hasDeclare(statement)) return { kind: 'unresolved' };
          return { kind, decl, scope };
        }
        if (bindingNames(decl.name).includes(name)) return { kind: 'unresolved' };
      }
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isModuleDeclaration(statement)) &&
      statement.name &&
      ts.isIdentifier(statement.name) &&
      statement.name.text === name
    ) {
      return { kind: 'unresolved' };
    } else if (
      // `import X = O.Y` also binds X inside a namespace body.
      (isSourceFile || ts.isImportEqualsDeclaration(statement)) &&
      importBinds(statement, name)
    ) {
      return { kind: 'unresolved' };
    }
  }
  return { kind: 'none' };
}

function importBinds(statement: ts.Statement, name: string): boolean {
  if (ts.isImportEqualsDeclaration(statement)) return statement.name.text === name;
  if (!ts.isImportDeclaration(statement) || !statement.importClause) return false;
  const clause = statement.importClause;
  if (clause.name && clause.name.text === name) return true;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return bindings.name.text === name;
  return bindings.elements.some((e) => e.name.text === name);
}

/** Every node in the file that passes `test`. */
function nodesInFile<T extends ts.Node>(file: ts.SourceFile, test: (n: ts.Node) => n is T): T[] {
  const out: T[] = [];
  const visit = (n: ts.Node): void => {
    if (test(n)) out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(file);
  return out;
}

/**
 * The dotted name of a namespace declaration, such as `A.B`. In
 * `namespace A.B { }` the A part is a declaration of its own, named `A`.
 */
function namespacePath(decl: ts.ModuleDeclaration): string {
  const parts: string[] = [];
  for (let n: ts.Node = decl; !ts.isSourceFile(n); n = n.parent) {
    if (ts.isModuleDeclaration(n)) parts.unshift(JSON.stringify(n.name.text));
  }
  return parts.join('.');
}

/**
 * True when a namespace block named `path` (other than `except`) declares
 * `name`. Namespace blocks with the same name are merged: what one declares
 * can be used by name in the others. Never guess which value wins.
 */
function namespaceDeclares(
  file: ts.SourceFile,
  path: string,
  name: string,
  except?: ts.ModuleBlock,
): boolean {
  return nodesInFile(file, ts.isModuleBlock).some(
    (other) =>
      other !== except &&
      namespacePath(other.parent) === path &&
      bindingInStatements(other.statements, name, other, false).kind !== 'none',
  );
}

/** Name of an enum member, when it is written as a plain name or a string. */
function memberName(member: ts.EnumMember): string | undefined {
  const name = ts.isComputedPropertyName(member.name) ? member.name.expression : member.name;
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

/** True when a statement is written with `declare`. */
function hasDeclare(statement: ts.VariableStatement): boolean {
  return (statement.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword);
}

/** True when the variable statement that holds `decl` has `export`. */
function isExported(decl: ts.VariableDeclaration): boolean {
  const statement = decl.parent.parent;
  return (
    ts.isVariableStatement(statement) &&
    (statement.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  );
}

/** The binding of `name` that `scope` itself introduces, if any. */
function bindingAt(scope: ts.Node, name: string): Binding {
  if (ts.isSourceFile(scope)) return bindingInStatements(scope.statements, name, scope, true);
  if (ts.isBlock(scope)) return bindingInStatements(scope.statements, name, scope, false);
  if (ts.isModuleBlock(scope)) {
    const own = bindingInStatements(scope.statements, name, scope, false);
    // An exported `let` can be changed from outside this block (`A.X = ...`,
    // or `X = ...` in a merged block), so its first value is not proof.
    if (own.kind === 'let' && isExported(own.decl)) return { kind: 'unresolved' };
    if (own.kind !== 'none') return own;
    const path = namespacePath(scope.parent);
    return namespaceDeclares(scope.getSourceFile(), path, name, scope)
      ? { kind: 'unresolved' }
      : { kind: 'none' };
  }
  if (ts.isModuleDeclaration(scope) && ts.isIdentifier(scope.name) && scope.name.text === name) {
    // Inside `namespace A.B { }`, `B` is the namespace object itself. The B
    // part is not a statement of any block, so check each part's own name.
    return { kind: 'unresolved' };
  }
  if (ts.isModuleDeclaration(scope) && scope.body && ts.isModuleDeclaration(scope.body)) {
    // `namespace A.B { }`: the A part has no block here, but inside it the
    // names from every `namespace A { }` block can be used.
    return namespaceDeclares(scope.getSourceFile(), namespacePath(scope), name)
      ? { kind: 'unresolved' }
      : { kind: 'none' };
  }
  if (ts.isEnumDeclaration(scope)) {
    // Inside an enum, its members (from every declaration of that enum) can
    // be used by name, and they hide anything outside.
    const enumName = scope.name.text;
    const sameEnum = nodesInFile(scope.getSourceFile(), ts.isEnumDeclaration).filter(
      (e) => e.name.text === enumName,
    );
    const isMember = sameEnum.some((e) => e.members.some((m) => memberName(m) === name));
    return isMember ? { kind: 'unresolved' } : { kind: 'none' };
  }
  if (ts.isCaseBlock(scope)) {
    const statements = scope.clauses.flatMap((clause) => [...clause.statements]);
    return bindingInStatements(statements, name, scope, false);
  }
  if (ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) {
    const init = scope.initializer;
    if (init && ts.isVariableDeclarationList(init)) {
      for (const decl of init.declarations) {
        if (bindingNames(decl.name).includes(name)) return { kind: 'unresolved' };
      }
    }
    return { kind: 'none' };
  }
  if (ts.isCatchClause(scope)) {
    const v = scope.variableDeclaration;
    if (v && bindingNames(v.name).includes(name)) return { kind: 'unresolved' };
    return { kind: 'none' };
  }
  if (ts.isFunctionLike(scope)) {
    for (const param of scope.parameters) {
      if (bindingNames(param.name).includes(name)) return { kind: 'unresolved' };
    }
    // A named function expression binds its own name inside its body.
    if (ts.isFunctionExpression(scope) && scope.name && scope.name.text === name) {
      return { kind: 'unresolved' };
    }
    return { kind: 'none' };
  }
  if (ts.isClassExpression(scope) && scope.name && scope.name.text === name) {
    return { kind: 'unresolved' };
  }
  return { kind: 'none' };
}

/** True when `node` (an assignment target) mentions an identifier called `name`. */
function targetMentions(node: ts.Node, name: string): boolean {
  if (ts.isIdentifier(node)) return node.text === name;
  // `(x)`, `x!`, `x as T`, `<T>x` and `x satisfies T` still write to x.
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return targetMentions(node.expression, name);
  }
  if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node)) {
    // Destructuring assignment: any identifier with that name inside counts
    // (conservative: a default value or computed key also counts).
    let found = false;
    const visit = (n: ts.Node): void => {
      if (found) return;
      if (ts.isIdentifier(n) && n.text === name) {
        found = true;
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return found;
  }
  return false;
}

/** True when anything inside `container` writes to a variable called `name`. */
function hasWrite(container: ts.Node, name: string): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      targetMentions(n.left, name)
    ) {
      found = true;
      return;
    }
    if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
      (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) &&
      targetMentions(n.operand, name)
    ) {
      found = true;
      return;
    }
    if (
      (ts.isForOfStatement(n) || ts.isForInStatement(n)) &&
      !ts.isVariableDeclarationList(n.initializer) &&
      targetMentions(n.initializer, name)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(container);
  return found;
}

/** Every name declared with `var` (or using) anywhere in the file. */
function collectVarNames(sourceFile: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclarationList(n) && declarationKind(n) === 'other') {
      for (const decl of n.declarations) bindingNames(decl.name).forEach((x) => names.add(x));
    }
    ts.forEachChild(n, visit);
  };
  visit(sourceFile);
  return names;
}

/** Template text of a numeric literal (times `sign`), or UNRESOLVED if not finite. */
function numberText(literal: string, sign: 1 | -1): Typed {
  const value = sign * Number(literal);
  return Number.isFinite(value) ? [{ text: String(value), isString: false }] : UNRESOLVED;
}

function strings(values: Resolved): Typed {
  return values === UNRESOLVED ? UNRESOLVED : values.map((text) => ({ text, isString: true }));
}

class Resolver {
  private readonly varNames: Set<string>;
  /** Declarations being resolved right now (cycle guard). */
  private readonly active = new Set<ts.VariableDeclaration>();
  /** Set when a result went over MAX_VARIANTS (reset by resolveOperation). */
  private overCap = false;

  constructor(private readonly sourceFile: ts.SourceFile) {
    this.varNames = collectVarNames(sourceFile);
  }

  /** The texts `expr` can have inside a template, or UNRESOLVED. */
  resolve(expr: ts.Expression): Resolved {
    const typed = this.resolveTyped(expr);
    return typed === UNRESOLVED ? UNRESOLVED : typed.map((piece) => piece.text);
  }

  /** Resolve an operation template, and say whether a failure came from the variant cap. */
  resolveOperation(template: ts.TemplateExpression): {
    values: Resolved;
    failed?: string;
    tooManyVariants: boolean;
  } {
    this.overCap = false;
    const result = this.resolveTemplate(template);
    return { ...result, tooManyVariants: result.values === UNRESOLVED && this.overCap };
  }

  /** UNRESOLVED when `count` variants is over the cap (and remember why). */
  private tooMany(count: number): boolean {
    if (count <= MAX_VARIANTS) return false;
    this.overCap = true;
    return true;
  }

  private resolveTyped(expr: ts.Expression): Typed {
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return [{ text: expr.text, isString: true }];
    }
    // Numbers and true/false become the same text JavaScript puts in a template.
    if (ts.isNumericLiteral(expr)) return numberText(expr.text, 1);
    if (
      ts.isPrefixUnaryExpression(expr) &&
      expr.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(expr.operand)
    ) {
      return numberText(expr.operand.text, -1);
    }
    if (expr.kind === ts.SyntaxKind.TrueKeyword) return [{ text: 'true', isString: false }];
    if (expr.kind === ts.SyntaxKind.FalseKeyword) return [{ text: 'false', isString: false }];
    if (ts.isTemplateExpression(expr)) return strings(this.resolveTemplate(expr).values);
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isTypeAssertionExpression(expr) ||
      ts.isNonNullExpression(expr) ||
      ts.isSatisfiesExpression(expr)
    ) {
      return this.resolveTyped(expr.expression);
    }
    if (ts.isConditionalExpression(expr)) {
      const whenTrue = this.resolveTyped(expr.whenTrue);
      if (whenTrue === UNRESOLVED) return UNRESOLVED;
      const whenFalse = this.resolveTyped(expr.whenFalse);
      if (whenFalse === UNRESOLVED) return UNRESOLVED;
      if (this.tooMany(whenTrue.length + whenFalse.length)) return UNRESOLVED;
      return [...whenTrue, ...whenFalse];
    }
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = this.resolveTyped(expr.left);
      if (left === UNRESOLVED) return UNRESOLVED;
      const right = this.resolveTyped(expr.right);
      if (right === UNRESOLVED) return UNRESOLVED;
      if (this.tooMany(left.length * right.length)) return UNRESOLVED;
      const out: Piece[] = [];
      for (const a of left) {
        for (const b of right) {
          // Without a string on either side, + adds numbers (1 + 2 is 3, not 12).
          if (!a.isString && !b.isString) return UNRESOLVED;
          out.push({ text: a.text + b.text, isString: true });
        }
      }
      return out;
    }
    if (ts.isIdentifier(expr)) return this.lookup(expr);
    return UNRESOLVED;
  }

  /**
   * Resolve a template span by span. On failure, `failed` is the source text
   * of the first ${...} expression that could not be resolved. `known` is the
   * text worked out so far: every variant on success, else the head joined
   * with the pieces before the one that failed.
   */
  resolveTemplate(template: ts.TemplateExpression): {
    values: Resolved;
    failed?: string;
    known: string[];
  } {
    let values: string[] = [template.head.text];
    for (const span of template.templateSpans) {
      const part = this.resolve(span.expression);
      if (part === UNRESOLVED || this.tooMany(values.length * part.length)) {
        const failed = span.expression.getText(this.sourceFile);
        return { values: UNRESOLVED, failed, known: values };
      }
      const next: string[] = [];
      for (const a of values) for (const b of part) next.push(a + b + span.literal.text);
      values = next;
    }
    return { values, known: values };
  }

  /**
   * The template's text with every ${...} piece that can be worked out filled
   * in, and each one that cannot replaced by PLACEHOLDER. UNRESOLVED when that
   * gives more than MAX_VARIANTS texts.
   */
  probeTemplate(template: ts.TemplateExpression): Resolved {
    let values: string[] = [template.head.text];
    for (const span of template.templateSpans) {
      const part = this.resolve(span.expression) ?? [PLACEHOLDER];
      if (this.tooMany(values.length * part.length)) return UNRESOLVED;
      const next: string[] = [];
      for (const a of values) for (const b of part) next.push(a + b + span.literal.text);
      values = next;
    }
    return values;
  }

  private lookup(id: ts.Identifier): Typed {
    const name = id.text;
    if (this.varNames.has(name)) return UNRESOLVED;
    for (let scope: ts.Node | undefined = id.parent; scope; scope = scope.parent) {
      const binding = bindingAt(scope, name);
      if (binding.kind === 'none') continue;
      if (binding.kind === 'unresolved') return UNRESOLVED;
      const { decl } = binding;
      if (!decl.initializer) return UNRESOLVED;
      if (binding.kind === 'let' && hasWrite(binding.scope, name)) return UNRESOLVED;
      if (this.active.has(decl)) return UNRESOLVED;
      this.active.add(decl);
      try {
        return this.resolveTyped(decl.initializer);
      } finally {
        this.active.delete(decl);
      }
    }
    return UNRESOLVED; // a global, or not declared in this file
  }
}

/**
 * True when the file has an import or export, or its extension makes it a
 * module (.mts .cts .mjs .cjs are always modules for TypeScript and Node). Any
 * other file without one is a global script: its top-level names and
 * namespaces are shared with other script files, which can change or extend
 * them.
 */
export function isModuleFile(file: string, sourceText: string): boolean {
  if (MODULE_EXT.test(file)) return true;
  const sourceFile = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, false);
  return ts.isExternalModule(sourceFile);
}

/** Find every GraphQL operation template in one TypeScript file. */
export function extractOperations(file: string, sourceText: string): ExtractedOperation[] {
  const sourceFile = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
  const resolver = new Resolver(sourceFile);
  const operations: ExtractedOperation[] = [];
  const lineOf = (node: ts.Node): number =>
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

  const isOperation = (node: ts.TemplateExpression): boolean => {
    if (START.test(node.head.text)) return true;
    // Test the start again with the ${...} pieces filled in, up to the first
    // one that cannot be worked out: the keyword may come right after a piece
    // (`${H}query`) or after a # comment line that holds one (`# ${x}\nquery`).
    const { known } = resolver.resolveTemplate(node);
    if (known.some((v) => START.test(v))) return true;
    // Any later line (before or after a ${...} piece) that starts a named
    // operation also counts, even when a piece cannot be worked out
    // (`# fetch ${id}\n query A`).
    // The pieces that can be worked out are filled in first: the line break or
    // the keyword may come from a constant (`# fetch ${id}\n${KW} A`). Too
    // many texts to try counts as an operation.
    const probe = resolver.probeTemplate(node);
    return probe === UNRESOLVED || probe.some((v) => LATER_START.test(v));
  };

  const visit = (node: ts.Node): void => {
    // A literal type (type T = `query`) is a type, never a value sent to go.
    if (
      ts.isNoSubstitutionTemplateLiteral(node) &&
      !ts.isLiteralTypeNode(node.parent) &&
      START.test(node.text)
    ) {
      operations.push({ file, line: lineOf(node), variants: [node.text] });
    } else if (ts.isTemplateExpression(node) && isOperation(node)) {
      const { values, failed, tooManyVariants } = resolver.resolveOperation(node);
      if (values === UNRESOLVED) {
        const unresolved = failed ?? '';
        const op: ExtractedOperation = { file, line: lineOf(node), variants: [], unresolved };
        if (tooManyVariants) op.tooManyVariants = true;
        operations.push(op);
      } else {
        operations.push({ file, line: lineOf(node), variants: values });
      }
      // Templates inside its ${...} pieces (`${a ? `query` : `mutation`} ...`) are
      // parts of this operation, already checked in its variants: not operations.
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return operations;
}

/**
 * Rules for a document that holds only fragments. Such a document is never sent
 * alone: it is pasted into queries with ${...}. So "never used" and "unknown
 * fragment" (a spread of a fragment pasted into the same query separately) are
 * not errors here; the query that uses it is checked with every rule.
 */
const FRAGMENT_ONLY_RULES = specifiedRules.filter(
  (rule) => rule !== NoUnusedFragmentsRule && rule !== KnownFragmentNamesRule,
);

/** GraphQL error messages for one document; [] when it is valid. */
export function validateDocument(schema: GraphQLSchema, documentText: string): string[] {
  let document;
  try {
    document = parse(documentText);
  } catch (error) {
    return [error instanceof GraphQLError ? error.message : String(error)];
  }
  const fragmentOnly = document.definitions.every((d) => d.kind === Kind.FRAGMENT_DEFINITION);
  const rules = fragmentOnly ? FRAGMENT_ONLY_RULES : specifiedRules;
  return validate(schema, document, rules).map((error) => error.message);
}

/** Parse schema/SOURCE. Throws an Error naming the missing or bad key. */
export function parseSchemaSource(text: string): SchemaSource {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const values: Partial<Record<keyof SchemaSource, string>> = {};
  lines.forEach((line, index) => {
    const eq = line.indexOf('=');
    if (eq < 0) throw new Error(`line ${index + 1} is not key=value`);
    const key = line.slice(0, eq) as keyof SchemaSource;
    if (!SOURCE_KEYS.includes(key)) throw new Error(`unknown key "${key}"`);
    if (values[key] !== undefined) throw new Error(`duplicate key "${key}"`);
    values[key] = line.slice(eq + 1);
  });
  for (const key of SOURCE_KEYS) {
    if (values[key] === undefined) throw new Error(`missing key "${key}"`);
  }
  if (!values.repo) throw new Error('key "repo" is empty');
  if (!values.path) throw new Error('key "path" is empty');
  if (!/^[0-9a-f]{40}$/.test(values.commit as string)) {
    throw new Error('key "commit" must be 40 lowercase hex characters');
  }
  if (!/^[0-9a-f]{64}$/.test(values.sha256 as string)) {
    throw new Error('key "sha256" must be 64 lowercase hex characters');
  }
  return values as SchemaSource;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Check that schema/SOURCE is well formed and its sha256 matches the schema file. */
export function checkSchemaSource(
  schemaFile: string,
  sourceFile: string,
): { source: SchemaSource } | { error: string } {
  let source: SchemaSource;
  try {
    source = parseSchemaSource(fs.readFileSync(sourceFile, 'utf8'));
  } catch (error) {
    return { error: `ERROR ${SOURCE_REL}: ${errorMessage(error)}` };
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(schemaFile);
  } catch (error) {
    return { error: `ERROR ${SCHEMA_REL}: ${errorMessage(error)}` };
  }
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actual !== source.sha256) {
    return {
      error:
        `ERROR ${SCHEMA_REL} sha256 ${actual} does not match ${SOURCE_REL} sha256 ` +
        `${source.sha256}; run npm run schema:update -- ${source.tag || source.commit}`,
    };
  }
  return { source };
}

/** The real path of `file` (symbolic links followed), or undefined if it does not exist. */
function realPath(file: string): string | undefined {
  try {
    return fs.realpathSync(file);
  } catch {
    return undefined;
  }
}

/**
 * Every source file under <rootDir>/src (sorted), minus declaration files and
 * src/generated/. Symbolic links are followed (tsc follows them too); each real
 * folder is read once, so a link that points back up cannot loop, and each
 * real file is listed once.
 */
function listSourceFiles(rootDir: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const seenFiles = new Set<string>();
  const generated = realPath(path.join(rootDir, 'src', 'generated'));
  const walk = (relDir: string): void => {
    const real = realPath(path.join(rootDir, relDir));
    if (real === undefined || real === generated || seen.has(real)) return;
    seen.add(real);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(real, { withFileTypes: true });
    } catch {
      return; // not a readable folder
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = `${relDir}/${entry.name}`;
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        let target: fs.Stats;
        try {
          target = fs.statSync(path.join(rootDir, rel));
        } catch {
          continue; // broken link: there is no file to read
        }
        isDirectory = target.isDirectory();
        isFile = target.isFile();
      }
      if (isDirectory) {
        walk(rel);
      } else if (isFile && SOURCE_EXT.test(rel) && !DECLARATION_EXT.test(rel)) {
        // A file reached by two paths (one a link) is read once, under the
        // first path in scan order, so its operations are not counted twice.
        const realFile = realPath(path.join(rootDir, rel)) ?? rel;
        if (seenFiles.has(realFile)) continue;
        seenFiles.add(realFile);
        out.push(rel);
      }
    }
  };
  walk('src');
  return out;
}

function failure(line: string): RunResult {
  return {
    exitCode: 1,
    lines: [line],
    operationCount: 0,
    documentCount: 0,
    invalidCount: 0,
    unresolvedCount: 0,
  };
}

/** Scan <rootDir>/src and validate every operation. Returns output lines; prints nothing. */
export function runValidation(opts: { rootDir: string; schemaPath?: string }): RunResult {
  const { rootDir, schemaPath } = opts;
  let schemaFile: string;
  let label: string;
  if (schemaPath !== undefined) {
    schemaFile = path.resolve(schemaPath);
    label = `${schemaPath} (--schema override)`;
  } else {
    schemaFile = path.join(rootDir, SCHEMA_REL);
    const checked = checkSchemaSource(schemaFile, path.join(rootDir, SOURCE_REL));
    if ('error' in checked) return failure(checked.error);
    const { source } = checked;
    label = `${source.repo} ${source.tag || source.commit} (${source.commit.slice(0, 7)})`;
  }

  let schema: GraphQLSchema;
  try {
    schema = buildSchema(fs.readFileSync(schemaFile, 'utf8'));
  } catch (error) {
    return failure(`ERROR cannot load schema ${schemaFile}: ${errorMessage(error)}`);
  }

  const files = listSourceFiles(rootDir);
  const lines: string[] = [];
  let operationCount = 0;
  let documentCount = 0;
  let invalidCount = 0;
  let unresolvedCount = 0;

  for (const rel of files) {
    const text = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    const script = !isModuleFile(rel, text);
    for (const op of extractOperations(rel, text)) {
      operationCount += 1;
      if (script) {
        // Names in a file with no import or export are global: another file
        // can change them, so no value found here is proof.
        unresolvedCount += 1;
        lines.push(
          `UNRESOLVED ${op.file}:${op.line} file has no import or export (add \`export {};\`)`,
        );
        continue;
      }
      if (op.unresolved !== undefined) {
        unresolvedCount += 1;
        const why = op.tooManyVariants
          ? `too many variants (over ${MAX_VARIANTS}) at interpolation`
          : 'cannot resolve interpolation';
        lines.push(`UNRESOLVED ${op.file}:${op.line} ${why} \${${op.unresolved}}`);
        continue;
      }
      op.variants.forEach((variant, index) => {
        documentCount += 1;
        const messages = validateDocument(schema, variant);
        if (messages.length === 0) return;
        invalidCount += 1;
        const tag = op.variants.length > 1 ? `[variant ${index + 1}/${op.variants.length}] ` : '';
        for (const message of messages) {
          lines.push(`INVALID ${op.file}:${op.line} ${tag}${message}`);
        }
      });
    }
  }

  if (operationCount === 0) lines.push('ERROR no GraphQL operations found in src/');
  lines.push(
    `Checked ${operationCount} operations (${documentCount} documents) in ${files.length} files ` +
      `against ${label}: ${invalidCount} invalid, ${unresolvedCount} unresolved`,
  );
  const failed = operationCount === 0 || invalidCount > 0 || unresolvedCount > 0;
  return {
    exitCode: failed ? 1 : 0,
    lines,
    operationCount,
    documentCount,
    invalidCount,
    unresolvedCount,
  };
}

const USAGE = [
  'Usage: npm run validate:graphql [-- --schema <path>]',
  '',
  'Checks every GraphQL operation in src/ against schema/lacylights-go.graphql',
  '(after checking its sha256 against schema/SOURCE), or against <path> when',
  '--schema is given. A relative path is resolved from the folder the command',
  'runs in. npm run always runs from the repo root, so with npm run give a path',
  'relative to the repo root, or an absolute path.',
].join('\n');

/** CLI entry. argv = process.argv.slice(2). Prints results and returns the exit code. */
export function main(argv: string[]): number {
  let schemaPath: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      return 0;
    }
    let value: string | undefined;
    if (arg === '--schema') {
      value = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--schema=')) {
      value = arg.slice('--schema='.length);
    } else {
      console.error(`Unknown argument: ${arg}\n${USAGE}`);
      return 2;
    }
    if (!value || value.startsWith('-')) {
      console.error(`--schema needs a file path\n${USAGE}`);
      return 2;
    }
    schemaPath = value;
  }

  const result = runValidation({ rootDir: path.resolve(__dirname, '..'), schemaPath });
  for (const line of result.lines) {
    if (line.startsWith('Checked ')) console.log(line);
    else console.error(line);
  }
  return result.exitCode;
}

// exitCode (not process.exit) lets Node finish writing long output to a pipe first.
if (require.main === module) process.exitCode = main(process.argv.slice(2));
