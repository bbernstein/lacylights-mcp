/**
 * Tests for scripts/validate-graphql-ops.ts (npm run validate:graphql).
 *
 * The validator finds every GraphQL operation template in src/**\/*.ts,
 * fills in the ${...} pieces it can prove, and checks each resulting
 * document against the vendored lacylights-go schema. Anything it cannot
 * fill in is an error, never a skip.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildSchema, GraphQLSchema } from 'graphql';
import {
  ExtractedOperation,
  extractOperations,
  isModuleFile,
  main,
  runValidation,
  validateDocument,
} from '../../scripts/validate-graphql-ops';

const repoRoot = path.resolve(__dirname, '..', '..');
const repoSchema = path.join(repoRoot, 'schema', 'lacylights-go.graphql');
const repoSource = path.join(repoRoot, 'schema', 'SOURCE');
const repoClient = path.join(repoRoot, 'src', 'services', 'graphql-client-simple.ts');

let schema: GraphQLSchema;

beforeAll(() => {
  schema = buildSchema(fs.readFileSync(repoSchema, 'utf8'));
});

const tempDirs: string[] = [];

function makeTemp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gql-ops-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A temp repo root with schema/ copied from this repo and the given files. */
function makeRoot(files: Record<string, string>, withSchema = true): string {
  const root = makeTemp();
  if (withSchema) {
    fs.mkdirSync(path.join(root, 'schema'));
    fs.copyFileSync(repoSchema, path.join(root, 'schema', 'lacylights-go.graphql'));
    fs.copyFileSync(repoSource, path.join(root, 'schema', 'SOURCE'));
  }
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return root;
}

interface Checked {
  op: ExtractedOperation;
  messages: string[][];
}

function check(src: string): Checked[] {
  return extractOperations('src/x.ts', src).map((op) => ({
    op,
    messages: op.variants.map((v) => validateDocument(schema, v)),
  }));
}

/** 1-based line of the first occurrence of `needle` in `text`. */
function lineOf(text: string, needle: string): number {
  const index = text.indexOf(needle);
  if (index < 0) throw new Error(`needle not found: ${needle}`);
  return text.slice(0, index).split('\n').length;
}

const VALID_OP_SRC = 'export const q = `query GetProjects { projects { id name } }`;\n';

describe('validate-graphql-ops', () => {
  it('accepts a valid operation', () => {
    const result = check('const q = `query GetProjects { projects { id name } }`;');
    expect(result).toHaveLength(1);
    expect(result[0].op.variants).toHaveLength(1);
    expect(result[0].op.unresolved).toBeUndefined();
    expect(result[0].messages).toEqual([[]]);
    expect(result[0].op.file).toBe('src/x.ts');
    expect(result[0].op.line).toBe(1);
  });

  it('reports an unknown field on BulkDeleteResult', () => {
    const result = check(
      'const q = `mutation B($ids: [ID!]!) { bulkDeleteFixtures(fixtureIds: $ids) { successCount } }`;',
    );
    expect(result).toHaveLength(1);
    expect(result[0].messages[0].join('\n')).toContain(
      'Cannot query field "successCount" on type "BulkDeleteResult"',
    );
  });

  it('reports an unknown mutation', () => {
    const result = check('const q = `mutation S { setSetting(key: "a", value: "b") }`;');
    expect(result).toHaveLength(1);
    expect(result[0].messages[0].join('\n')).toContain(
      'Cannot query field "setSetting" on type "Mutation"',
    );
  });

  it('reports Device.lastSeen', () => {
    const result = check(
      'const q = `query C($f: String!) { checkDevice(fingerprint: $f) { device { lastSeen } } }`;',
    );
    expect(result).toHaveLength(1);
    expect(result[0].messages[0].join('\n')).toContain(
      'Cannot query field "lastSeen" on type "Device"',
    );
  });

  it('resolves a const interpolation', () => {
    const result = check(
      ['const SEL = `id name`;', 'const q = `query P { projects { ${SEL} } }`;'].join('\n'),
    );
    expect(result).toHaveLength(1);
    expect(result[0].op.variants).toEqual(['query P { projects { id name } }']);
    expect(result[0].messages).toEqual([[]]);
  });

  it('validates both sides of a conditional', () => {
    const src = [
      'export function build(withSource: boolean): string {',
      '  const extra = withSource ? `\\n source` : `\\n bogusField`;',
      '  return `query D { fixtureDefinitions { id isBuiltIn${extra} } }`;',
      '}',
      '',
    ].join('\n');
    const result = check(src);
    expect(result).toHaveLength(1);
    expect(result[0].op.variants).toHaveLength(2);
    expect(result[0].messages[0]).toEqual([]);
    expect(result[0].messages[1].join('\n')).toContain(
      'Cannot query field "bogusField" on type "FixtureDefinition"',
    );

    const root = makeRoot({ 'src/x.ts': src });
    const run = runValidation({ rootDir: root });
    expect(run.exitCode).toBe(1);
    expect(run.operationCount).toBe(1);
    expect(run.documentCount).toBe(2);
    expect(run.invalidCount).toBe(1);
    const line = lineOf(src, '`query D');
    expect(run.lines).toContainEqual(
      expect.stringMatching(
        new RegExp(`^INVALID src/x\\.ts:${line} \\[variant 2/2\\] .*bogusField`),
      ),
    );
    expect(run.lines.some((l) => l.includes('[variant 1/2]'))).toBe(false);
  });

  it('reports an unresolvable interpolation', () => {
    const result = check('function f(field: string) { return `query Q { projects { ${field} } }`; }');
    expect(result).toHaveLength(1);
    expect(result[0].op.unresolved).toBe('field');
    expect(result[0].op.variants).toEqual([]);
  });

  it('resolves identifiers by lexical scope', () => {
    const src = [
      'function a() {',
      '  const selection = `id name`;',
      '  return `query Q1 { projects { ${selection} } }`;',
      '}',
      'function b() {',
      '  const selection = `bogusField`;',
      '  return `query Q2 { projects { ${selection} } }`;',
      '}',
    ].join('\n');
    const result = check(src);
    expect(result).toHaveLength(2);
    expect(result[0].op.variants).toEqual(['query Q1 { projects { id name } }']);
    expect(result[0].messages).toEqual([[]]);
    expect(result[1].op.variants).toEqual(['query Q2 { projects { bogusField } }']);
    expect(result[1].messages[0].join('\n')).toContain(
      'Cannot query field "bogusField" on type "Project"',
    );
  });

  it('reports a reassigned let as unresolved', () => {
    const reassigned = check(
      [
        'let sel = `id`;',
        'sel = `bogus`;',
        'const q = `query Q { projects { ${sel} } }`;',
      ].join('\n'),
    );
    expect(reassigned).toHaveLength(1);
    expect(reassigned[0].op.unresolved).toBe('sel');
    expect(reassigned[0].op.variants).toEqual([]);

    const destructured = check(
      [
        'let sel2 = `id`;',
        '[sel2] = [`bogus`];',
        'const q = `query Q { projects { ${sel2} } }`;',
      ].join('\n'),
    );
    expect(destructured).toHaveLength(1);
    expect(destructured[0].op.unresolved).toBe('sel2');
    expect(destructured[0].op.variants).toEqual([]);

    const untouched = check(
      ['let sel3 = `id name`;', 'const q = `query Q { projects { ${sel3} } }`;'].join('\n'),
    );
    expect(untouched).toHaveLength(1);
    expect(untouched[0].op.unresolved).toBeUndefined();
    expect(untouched[0].op.variants).toEqual(['query Q { projects { id name } }']);
    expect(untouched[0].messages).toEqual([[]]);
  });

  it('reports parameters and property access as unresolved', () => {
    const result = check(
      [
        'class C {',
        '  sel = `id`;',
        '  q() { return `query Q1 { projects { ${this.sel} } }`; }',
        '}',
        'const obj = { sel: `id` };',
        'const q2 = `query Q2 { projects { ${obj.sel} } }`;',
      ].join('\n'),
    );
    expect(result).toHaveLength(2);
    expect(result[0].op.unresolved).toBe('this.sel');
    expect(result[0].op.variants).toEqual([]);
    expect(result[1].op.unresolved).toBe('obj.sel');
    expect(result[1].op.variants).toEqual([]);
  });

  it('ignores non-GraphQL templates', () => {
    const result = check(
      [
        'function m(f: string, t: string, x: string) {',
        '  const a = `Cannot query field "${f}" on type "${t}"`;',
        '  const b = `querying ${x}`;',
        '  return a + b;',
        '}',
      ].join('\n'),
    );
    expect(result).toHaveLength(0);
  });

  it('validates fragment-only documents without the unused-fragment rule', () => {
    const good = check('const F = `fragment F on Project { id name }`;');
    expect(good).toHaveLength(1);
    expect(good[0].messages).toEqual([[]]);

    const bad = check('const G = `fragment G on Project { bogusField }`;');
    expect(bad).toHaveLength(1);
    expect(bad[0].messages[0].join('\n')).toContain(
      'Cannot query field "bogusField" on type "Project"',
    );
  });

  it('lets a fragment-only document spread a fragment pasted in elsewhere', () => {
    const src = [
      'const B = `fragment B on FixtureInstance { id }`;',
      'const A = `fragment A on Project { fixtures { ...B } }`;',
      'const Q = `query Q { projects { ...A } } ${A} ${B}`;',
      'const Missing = `query M { projects { ...A } } ${A}`;',
      'const Bad = `fragment C on Project { bogusField fixtures { ...B } }`;',
    ].join('\n');
    const result = check(src);
    expect(result.map((r) => r.messages)).toEqual([
      [[]],
      [[]],
      [[]],
      [['Unknown fragment "B".']],
      [['Cannot query field "bogusField" on type "Project".']],
    ]);
  });

  it('fails when no operations are found', () => {
    const root = makeRoot({ 'src/a.ts': 'export const x = 1;\n' });
    const run = runValidation({ rootDir: root });
    expect(run.exitCode).toBe(1);
    expect(run.operationCount).toBe(0);
    expect(run.lines).toContain('ERROR no GraphQL operations found in src/');
  });

  it('fails on a sha256 mismatch', () => {
    const root = makeRoot({ 'src/ok.ts': VALID_OP_SRC });
    fs.appendFileSync(path.join(root, 'schema', 'lacylights-go.graphql'), '\n');
    const run = runValidation({ rootDir: root });
    expect(run.exitCode).toBe(1);
    expect(run.lines.some((l) => l.startsWith('ERROR schema/lacylights-go.graphql sha256 '))).toBe(
      true,
    );

    const noSource = makeRoot({ 'src/ok.ts': VALID_OP_SRC });
    fs.rmSync(path.join(noSource, 'schema', 'SOURCE'));
    const run2 = runValidation({ rootDir: noSource });
    expect(run2.exitCode).toBe(1);
    expect(run2.lines.some((l) => l.startsWith('ERROR schema/SOURCE: '))).toBe(true);
  });

  it('skips the SOURCE check with --schema', () => {
    const root = makeRoot({ 'src/ok.ts': VALID_OP_SRC });
    fs.appendFileSync(path.join(root, 'schema', 'lacylights-go.graphql'), '\n');
    const run = runValidation({ rootDir: root, schemaPath: repoSchema });
    expect(run.exitCode).toBe(0);
    expect(run.lines.some((l) => l.includes('sha256'))).toBe(false);
    expect(run.lines[run.lines.length - 1]).toMatch(/\(--schema override\): 0 invalid, 0 unresolved$/);
  });

  it('excludes src/generated and .d.ts files', () => {
    const bad = 'export const q = `query Bad { projects { bogusField } }`;\n';
    const root = makeRoot({
      'src/generated/g.ts': bad,
      'src/t.d.ts': bad,
      'src/ok.ts': VALID_OP_SRC,
    });
    const run = runValidation({ rootDir: root });
    expect(run.exitCode).toBe(0);
    expect(run.operationCount).toBe(1);
  });

  it('reports operations in a file with no import or export as unresolved', () => {
    // Without an import or export, a file is a global script: another script
    // file can write its top-level let or add to its namespaces.
    const root = makeRoot({
      'src/a.ts': [
        "let F = 'id';",
        'const q1 = `query Q1 { projects { ${F} } }`;',
        'const q2 = `query Q2 { projects { id } }`;',
      ].join('\n'),
      'src/b.ts': "F = 'bogusField';\n",
      'src/c.ts': [
        'export {};',
        "let F = 'id';",
        'const q3 = `query Q3 { projects { ${F} } }`;',
      ].join('\n'),
    });
    const run = runValidation({ rootDir: root });
    expect(run.exitCode).toBe(1);
    expect(run.operationCount).toBe(3);
    expect(run.unresolvedCount).toBe(2);
    expect(run.invalidCount).toBe(0);
    expect(run.lines.filter((l) => l.startsWith('UNRESOLVED '))).toEqual([
      'UNRESOLVED src/a.ts:2 file has no import or export (add `export {};`)',
      'UNRESOLVED src/a.ts:3 file has no import or export (add `export {};`)',
    ]);

    expect(isModuleFile('x.ts', "import * as fs from 'fs';")).toBe(true);
    expect(isModuleFile('x.ts', 'export {};')).toBe(true);
    expect(isModuleFile('x.ts', 'export const a = 1;')).toBe(true);
    expect(isModuleFile('x.ts', 'const a = 1;')).toBe(false);
  });

  it('treats .mts, .cts, .mjs and .cjs files as modules even with no import or export', () => {
    expect(isModuleFile('x.mts', 'const a = 1;')).toBe(true);
    expect(isModuleFile('x.cts', 'const a = 1;')).toBe(true);
    expect(isModuleFile('x.mjs', 'const a = 1;')).toBe(true);
    expect(isModuleFile('x.cjs', 'const a = 1;')).toBe(true);
    expect(isModuleFile('x.tsx', 'const a = 1;')).toBe(false);
    expect(isModuleFile('x.js', 'const a = 1;')).toBe(false);

    const op = (name: string): string =>
      `const q = \`\n  query ${name} {\n    projects { id }\n  }\n\`;\n`;
    const root = makeRoot({
      'src/a.mts': op('A'),
      'src/b.cts': op('B'),
      'src/c.ts': op('C'),
    });
    const run = runValidation({ rootDir: root });
    expect(run.operationCount).toBe(3);
    expect(run.unresolvedCount).toBe(1);
    expect(run.lines.filter((l) => l.startsWith('UNRESOLVED '))).toEqual([
      'UNRESOLVED src/c.ts:1 file has no import or export (add `export {};`)',
    ]);
  });

  it('scans src from the repo root, not the current directory', () => {
    const originalCwd = process.cwd();
    const emptyDir = makeTemp();
    const root = makeRoot({ 'src/ok.ts': VALID_OP_SRC });
    try {
      process.chdir(emptyDir);
      // (a) runValidation uses the root it is given.
      const run = runValidation({ rootDir: root });
      expect(run.exitCode).toBe(0);
      expect(run.operationCount).toBe(1);
      // (b) main finds the repo from the script's own location.
      expect(main([])).toBe(0);
      // (c) a relative --schema is resolved from the current directory.
      expect(main(['--schema', path.relative(process.cwd(), repoSchema)])).toBe(0);
      // (d) The path above can climb all the way to "/", where it also works
      // from the repo root. A plain name that only exists in the current
      // directory tells the two apart.
      fs.copyFileSync(repoSchema, path.join(emptyDir, 'cwd-only-schema.graphql'));
      expect(main(['--schema', 'cwd-only-schema.graphql'])).toBe(0);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('reports shadowing bindings as unresolved', () => {
    const result = check(
      [
        'const sel = `id`;',
        'function f1() {',
        '  for (const sel of [`bogusField`]) { const q = `query Q1 { projects { ${sel} } }`; }',
        '}',
        'function f2() {',
        '  try {} catch (sel) { const q = `query Q2 { projects { ${sel} } }`; }',
        '}',
        'function f3(obj: { sel: string }) {',
        '  const { sel } = obj;',
        '  const q = `query Q3 { projects { ${sel} } }`;',
        '}',
      ].join('\n'),
    );
    expect(result).toHaveLength(3);
    for (const r of result) {
      expect(r.op.unresolved).toBe('sel');
      expect(r.op.variants).toEqual([]);
    }
  });

  it('reads names inside namespaces and enums the way TypeScript does', () => {
    const hidden = check(
      [
        'namespace O { export const Y = `bogusField`; }',
        'const X = `id`;',
        'namespace N1 { import X = O.Y; export const q = `query Q1 { projects { ${X} } }`; }',
        'enum E1 { X = `bogusField`, Q = `query Q2 { projects { ${X} } }` }',
        "enum E2 { 'X' = `bogusField`, Q = `query Q3 { projects { ${X} } }` }",
        'enum E3 { X = `bogusField` }',
        'enum E3 { Q = `query Q4 { projects { ${X} } }` }',
        'namespace N2 { export const X = `bogusField`; }',
        'namespace N2 { export const q = `query Q5 { projects { ${X} } }`; }',
        'namespace A.B { export const X = `bogusField`; }',
        'namespace A { export namespace B { export const q = `query Q6 { projects { ${X} } }`; } }',
      ].join('\n'),
    );
    expect(hidden.map((r) => r.op.variants)).toEqual([[], [], [], [], [], []]);
    for (const r of hidden) expect(r.op.unresolved).toBe('X');

    // Names the namespace or enum does not declare still come from outside.
    const outer = check(
      [
        'const X = `id`;',
        'namespace Other { export const X = `bogusField`; }',
        'namespace N { export const q = `query Q1 { projects { ${X} } }`; }',
        'namespace M { const X = `name`; export const q = `query Q2 { projects { ${X} } }`; }',
        'enum E { Y = `bogusField`, Q = `query Q3 { projects { ${X} } }` }',
        'namespace A.B { export const X = `bogusField`; }',
        'namespace C.B { export const q = `query Q4 { projects { ${X} } }`; }',
      ].join('\n'),
    );
    expect(outer.map((r) => r.op.variants)).toEqual([
      ['query Q1 { projects { id } }'],
      ['query Q2 { projects { name } }'],
      ['query Q3 { projects { id } }'],
      ['query Q4 { projects { id } }'],
    ]);
  });

  it('reads names from the outer parts of a dotted namespace name', () => {
    // Inside `namespace A.B { }`, names from every `namespace A { }` block can
    // be used by name (and inside `namespace C.D.E { }`, those of `C.D`).
    const hidden = check(
      [
        'const X = `id`;',
        'namespace A { export const X = `bogusField`; }',
        'namespace A.B { export const q = `query Q1 { projects { ${X} } }`; }',
        'namespace C.D { export const X = `bogusField`; }',
        'namespace C.D.E { export const q = `query Q2 { projects { ${X} } }`; }',
      ].join('\n'),
    );
    expect(hidden.map((r) => r.op.variants)).toEqual([[], []]);
    for (const r of hidden) expect(r.op.unresolved).toBe('X');

    // When no outer part declares the name, the outside value is still used.
    const outer = check(
      [
        'const X = `id`;',
        'namespace F { export const Y = `bogusField`; }',
        'namespace F.G { export const q = `query Q3 { projects { ${X} } }`; }',
      ].join('\n'),
    );
    expect(outer.map((r) => r.op.variants)).toEqual([['query Q3 { projects { id } }']]);
  });

  it('treats each part of a dotted namespace name as the namespace itself', () => {
    // Inside `namespace A.B { }`, `B` is the namespace object, not an outer
    // constant named B. In `namespace A.B.C { }`, both B and C are.
    const hidden = check(
      [
        'export {};',
        'const B = `id`;',
        'const C = `id`;',
        'namespace A.B { export const q = `query Q1 { projects { ${B} } }`; }',
        'namespace D.B.E { export const q = `query Q2 { projects { ${B} } }`; }',
        'namespace D.F.C { export const q = `query Q3 { projects { ${C} } }`; }',
      ].join('\n'),
    );
    expect(hidden.map((r) => r.op.variants)).toEqual([[], [], []]);
    expect(hidden.map((r) => r.op.unresolved)).toEqual(['B', 'B', 'C']);

    // A name that is not one of the parts still comes from outside.
    const outer = check(
      [
        'export {};',
        'const X = `id`;',
        'namespace A.B { export const q = `query Q4 { projects { ${X} } }`; }',
      ].join('\n'),
    );
    expect(outer.map((r) => r.op.variants)).toEqual([['query Q4 { projects { id } }']]);
  });

  it('does not trust an exported let inside a namespace', () => {
    // Code outside the block can change it (`A.X = ...`, or `X = ...` in a
    // merged block), so the first value is not what gets sent.
    const changed = check(
      [
        "namespace A { export let X = 'id'; export const q = `query Q1 { projects { ${X} } }`; }",
        "namespace A { X = 'bogusField'; }",
        "namespace B { export let X = 'id'; export const q = `query Q2 { projects { ${X} } }`; }",
        "B.X = 'bogusField';",
      ].join('\n'),
    );
    expect(changed.map((r) => r.op.variants)).toEqual([[], []]);
    for (const r of changed) expect(r.op.unresolved).toBe('X');

    // A `let` the namespace keeps to itself, or an exported const, still resolves.
    const kept = check(
      [
        "namespace C { let X = 'id'; export const q = `query Q1 { projects { ${X} } }`; }",
        "namespace D { export const X = 'name'; export const q = `query Q2 { projects { ${X} } }`; }",
      ].join('\n'),
    );
    expect(kept.map((r) => r.op.variants)).toEqual([
      ['query Q1 { projects { id } }'],
      ['query Q2 { projects { name } }'],
    ]);
  });

  it('does not trust a declare const', () => {
    // `declare` emits no code, so at run time the name is some other global.
    const ambient = check(
      [
        'export {};',
        "declare const X: 'id';",
        "declare const Y = 'id';",
        "declare let Z: 'id';",
        "declare namespace N { const W = 'id'; }",
        'export const q1 = `query Q1 { projects { ${Y} } }`;',
        'export const q2 = `query Q2 { projects { ${Z} } }`;',
        'namespace N { export const q3 = `query Q3 { projects { ${W} } }`; }',
        'export const q4 = `query Q4 { projects { ${X} } }`;',
      ].join('\n'),
    );
    expect(ambient.map((r) => r.op.variants)).toEqual([[], [], [], []]);
    expect(ambient.map((r) => r.op.unresolved)).toEqual(['Y', 'Z', 'W', 'X']);

    // A plain const next to them still resolves.
    const plain = check(
      ['export {};', "const Y = 'id';", 'export const q = `query Q { projects { ${Y} } }`;'].join(
        '\n',
      ),
    );
    expect(plain.map((r) => r.op.variants)).toEqual([['query Q { projects { id } }']]);
  });

  it('detects an operation that starts with an interpolation', () => {
    const good = check(
      [
        'const FRAG = `fragment PF on Project { id }`;',
        'const q = `${FRAG}\\n query Q { projects { ...PF } }`;',
      ].join('\n'),
    );
    expect(good).toHaveLength(2);
    const query = good[1];
    expect(query.op.variants).toHaveLength(1);
    expect(query.op.variants[0]).toContain('fragment PF on Project { id }');
    expect(query.op.variants[0]).toContain('query Q { projects { ...PF } }');
    expect(query.messages).toEqual([[]]);

    const bad = check(
      [
        'const FRAG = `fragment PF on Project { id }`;',
        'const q = `${FRAG}\\n query Q { projects { ...PF bogusField } }`;',
      ].join('\n'),
    );
    expect(bad).toHaveLength(2);
    expect(bad[1].messages[0].join('\n')).toContain(
      'Cannot query field "bogusField" on type "Project"',
    );
  });

  it('reports a constant cycle as unresolved', () => {
    const src = [
      'const a = `${b}`;',
      'const b = `${a}`;',
      'const q = `query Q { projects { ${a} } }`;',
    ].join('\n');
    let ops: ExtractedOperation[] = [];
    expect(() => {
      ops = extractOperations('src/x.ts', src);
    }).not.toThrow();
    expect(ops).toHaveLength(1);
    expect(ops[0].unresolved).toBeDefined();
    expect(ops[0].variants).toEqual([]);
  });

  it('reports a let written through a TypeScript-only wrapper as unresolved', () => {
    const writes = ['sel! = `bogus`;', '(sel as string) = `bogus`;', '(<string>sel) = `bogus`;'];
    writes.push('(sel satisfies string) = `bogus`;');
    for (const write of writes) {
      const result = check(
        ['let sel = `id`;', write, 'const q = `query Q { projects { ${sel} } }`;'].join('\n'),
      );
      expect({ write, ops: result.length }).toEqual({ write, ops: 1 });
      expect({ write, unresolved: result[0].op.unresolved }).toEqual({ write, unresolved: 'sel' });
      expect(result[0].op.variants).toEqual([]);
    }
  });

  it('detects a ${...}-first operation after # comment lines', () => {
    const result = check(
      [
        'const FRAG = `fragment PF on Project { id }`;',
        'const q = `\\n  # a comment\\n  ${FRAG}\\n  query Q { projects { ...PF bogusField } }`;',
      ].join('\n'),
    );
    expect(result).toHaveLength(2);
    expect(result[1].op.variants).toHaveLength(1);
    expect(result[1].messages[0].join('\n')).toContain(
      'Cannot query field "bogusField" on type "Project"',
    );
  });

  it('needs a real new line before a later operation keyword', () => {
    // Text right after ${...} on the same line is not a line start.
    const sameLine = check(
      [
        'function m(n: string, msg: string) {',
        '  return `${n} query failed: ${msg}`;',
        '}',
      ].join('\n'),
    );
    expect(sameLine).toHaveLength(0);

    // A later line that starts a named operation still counts, even when the
    // first ${...} piece cannot be worked out.
    const laterLine = check(
      [
        'function m(frag: string) {',
        '  return `${frag}\\n  query Q { projects { id } }`;',
        '}',
      ].join('\n'),
    );
    expect(laterLine).toHaveLength(1);
    expect(laterLine[0].op.unresolved).toBe('frag');
    expect(laterLine[0].op.variants).toEqual([]);
  });

  it('detects an operation whose keyword shows only once its pieces are joined', () => {
    const shapes = [
      ['const N = `looks`;', 'const q = `\\n  # fetch ${N}\\n  query A { projects { nope } }`;'],
      ['const H = `# generated\\n`;', 'const q = `${H}query A { projects { nope } }`;'],
      ["const P = '';", 'const q = `${P}query A { projects { nope } }`;'],
      ['const q = `# ${"x"}\\nquery A { projects { nope } }`;'],
    ];
    for (const lines of shapes) {
      const src = lines.join('\n');
      const result = check(src);
      const ops = result.filter((r) => r.op.variants.some((v) => v.includes('nope')));
      expect({ src, ops: ops.length }).toEqual({ src, ops: 1 });
      expect(ops[0].messages[0].join('\n')).toMatch(/Cannot query field "nope"/);
    }

    // Prose whose pieces can all be worked out is still not an operation.
    const prose = check(['const n = 5;', 'const m = `${n} query failed`;'].join('\n'));
    expect(prose).toHaveLength(0);
  });

  it('detects a ${...}-first operation after # comment lines when a later piece is unknown', () => {
    // The joined text cannot be worked out here, so only the comment-line head
    // rule can find this operation; it must be reported, not skipped.
    const result = check(
      [
        'const FRAG = `fragment PF on Project { id }`;',
        'function m(x: string) {',
        '  return `\\n  # a comment\\n  ${FRAG}\\n  query Q { projects { ...PF ${x} } }`;',
        '}',
      ].join('\n'),
    );
    expect(result).toHaveLength(2);
    expect(result[1].op.unresolved).toBe('x');
    expect(result[1].op.variants).toEqual([]);
  });

  it('finds an operation after a GraphQL comma or a lone \\r line break', () => {
    // GraphQL skips commas like spaces, and a lone \r ends a # comment line.
    const shapes = [
      'const q = `,query A { projects { nope } }`;',
      'const q = `# c\\rquery A { projects { nope } }`;',
      'const q = `\\n , # c\\r , # d\\r\\n,query A { projects { nope } }`;',
    ];
    for (const line of shapes) {
      const src = ['export {};', line].join('\n');
      const result = check(src);
      expect({ src, ops: result.length }).toEqual({ src, ops: 1 });
      expect(result[0].messages[0].join('\n')).toMatch(/Cannot query field "nope"/);
    }

    // A later line after a ${...} piece the check cannot work out: a lone \r
    // counts as a line break, and commas before the keyword are skipped.
    for (const text of ['${frag}\\r  query Q { projects { id } }', '${frag}\\n , query Q { projects { id } }']) {
      const src = ['function m(frag: string) {', `  return \`${text}\`;`, '}'].join('\n');
      const result = check(src);
      expect({ src, ops: result.length }).toEqual({ src, ops: 1 });
      expect(result[0].op.unresolved).toBe('frag');
    }
  });

  it('stays fast on many # comment lines that end in \\r\\n', () => {
    // Each \r\n must match only one way, or a failed match retries every mix
    // and time doubles per line (26 lines took seconds before the fix).
    const shapes = [
      `export {};\nconst t = \`${'# note\\r\\n'.repeat(26)}done\`;`,
      `export {};\nconst N = '\\r\\n';\nconst t = \`${'# note${N}'.repeat(26)}done\`;`,
    ];
    for (const src of shapes) {
      const started = Date.now();
      const result = check(src);
      const ms = Date.now() - started;
      expect({ src, ops: result.length, slow: ms > 1000 }).toEqual({ src, ops: 0, slow: false });
    }

    // Still an operation after \r\n and lone \r comment lines.
    const found = check('export {};\nconst q = `# a\\r\\n# b\\rquery A { projects { nope } }`;');
    expect(found).toHaveLength(1);
    expect(found[0].messages[0].join('\n')).toMatch(/Cannot query field "nope"/);
  });

  it('reports an operation with an unknown piece before or after its keyword', () => {
    // An unknown piece inside a leading # comment line: the later query line
    // shows it is an operation, so it is reported, not skipped.
    const inComment = check(
      [
        'function m(id: string) {',
        '  return `\\n  # fetch ${id}\\n  query A { projects { nope } }`;',
        '}',
      ].join('\n'),
    );
    expect(inComment).toHaveLength(1);
    expect(inComment[0].op.unresolved).toBe('id');
    expect(inComment[0].op.variants).toEqual([]);

    // A known header piece, then the keyword, then an unknown piece: the start
    // is tested with the pieces filled in up to the unknown one.
    const knownHeader = check(
      [
        'const HDR = `# auto\\n`;',
        'function m(x: string) {',
        '  return `${HDR}query A { projects { ${x} } }`;',
        '}',
      ].join('\n'),
    );
    expect(knownHeader).toHaveLength(1);
    expect(knownHeader[0].op.unresolved).toBe('x');
    expect(knownHeader[0].op.variants).toEqual([]);
  });

  it('finds a later operation line made of constants after an unknown piece', () => {
    // The keyword, or the line break before it, comes from a constant that
    // sits after a ${...} piece the check cannot work out.
    const shapes = [
      ["const KW = 'query';", 'export const f = (id: string) => `# fetch ${id}\\n${KW} A { projects { id } }`;'],
      ["const NL = '\\n';", 'export const f = (id: string) => `# fetch ${id}${NL}query A { projects { id } }`;'],
    ];
    for (const lines of shapes) {
      const src = lines.join('\n');
      const result = check(src);
      expect({ src, ops: result.length }).toEqual({ src, ops: 1 });
      expect(result[0].op.unresolved).toBe('id');
      expect(result[0].op.variants).toEqual([]);
    }

    // An unknown piece between the line break and the keyword: the keyword is
    // not at the start of a line, so this is not an operation.
    const sameLine = check(
      ["const NL = '\\n';", 'export const f = (id: string) => `${NL}${id}query failed`;'].join('\n'),
    );
    expect(sameLine).toHaveLength(0);

    // Too many texts to try: counted as an operation (and reported), not skipped.
    const pieces = Array.from({ length: 11 }, () => "${c ? 'a' : 'b'}").join(' ');
    const tooMany = check(
      `export const f = (x: string, c: boolean) => \`\${x} ${pieces}\`;`,
    );
    expect(tooMany).toHaveLength(1);
    expect(tooMany[0].op.unresolved).toBe('x');
  });

  it('tests the start after a known piece even with no later line', () => {
    // A known piece, then the keyword with no name and no line break before
    // it, then an unknown piece: only the filled-in start shows the keyword.
    const result = check(
      [
        "const P = '';",
        'export function m(x: string) {',
        '  return `${P}query { projects { ${x} } }`;',
        '}',
      ].join('\n'),
    );
    expect(result).toHaveLength(1);
    expect(result[0].op.unresolved).toBe('x');
    expect(result[0].op.variants).toEqual([]);
  });

  it('ignores template literal types', () => {
    const src = ['type Kind = `query`;', 'type Op = `mutation M { x }` | `fragment`;'].join('\n');
    expect(extractOperations('src/x.ts', src)).toHaveLength(0);
    // The same text as a value is still an operation.
    expect(extractOperations('src/x.ts', 'const k = `query`;')).toHaveLength(1);
  });

  it('resolves number and boolean constants', () => {
    const src = [
      'const PAGE = 50;',
      'const BACK = -2;',
      'const ON = true;',
      'const OFF = false;',
      'const q = `query Q { a(n: ${PAGE}, m: ${BACK}, b: ${ON}, c: ${OFF}, d: ${0x10}, e: ${1.50}) }`;',
    ].join('\n');
    const [op] = extractOperations('src/x.ts', src);
    expect(op.unresolved).toBeUndefined();
    // Same text JavaScript would produce for these values.
    expect(op.variants).toEqual(['query Q { a(n: 50, m: -2, b: true, c: false, d: 16, e: 1.5) }']);

    // Only literal numbers and true/false are known; anything else stays unresolved.
    for (const piece of ['-x', '~1', '!ON', "-'a'", 'PAGE * 2']) {
      const [other] = extractOperations(
        'src/x.ts',
        `const ON = true; const PAGE = 5; function f(x: number) { return \`query Q { a(n: \${${piece}}) }\`; }`,
      );
      expect(other.unresolved).toBe(piece);
    }
  });

  it('does not check backtick pieces inside an operation on their own', () => {
    const src = [
      'export function op(sub: boolean): string {',
      '  return `${sub ? `subscription` : `query`} S { projects { id } }`;',
      '}',
      '',
    ].join('\n');
    const ops = extractOperations('src/x.ts', src);
    expect(ops).toHaveLength(1);
    expect(ops[0].variants).toEqual([
      'subscription S { projects { id } }',
      'query S { projects { id } }',
    ]);

    // Inside a template that is not an operation, an operation is still found.
    const inLog = extractOperations(
      'src/x.ts',
      'console.log(`sent ${`query X { projects { id } }`}`);',
    );
    expect(inLog).toHaveLength(1);
    expect(inLog[0].variants).toEqual(['query X { projects { id } }']);

    // The real run counts one operation and passes.
    const root = makeRoot({
      'src/x.ts': 'export const q = `${1 > 0 ? `query` : `query`} Q { projects { id } }`;\n',
    });
    const run = runValidation({ rootDir: root });
    expect(run.lines.filter((l) => !l.startsWith('Checked '))).toEqual([]);
    expect(run.exitCode).toBe(0);
    expect(run.operationCount).toBe(1);
    expect(run.documentCount).toBe(2);
  });

  it('only joins + as text when one side is a string', () => {
    const one = (decls: string, piece: string): ExtractedOperation => {
      const ops = extractOperations(
        'src/x.ts',
        `${decls} function f(c: boolean) { return \`query Q { a(n: \${${piece}}) }\`; }`,
      );
      expect(ops).toHaveLength(1);
      return ops[0];
    };
    // Number + number is addition in JavaScript, so it is not filled in as text.
    for (const piece of ['1 + 2', '0.5 + 0.5', 'ON + 1', 'N', '(c ? "a" : 1) + 1']) {
      const op = one('const ON = true; const N = 25 + 25;', piece);
      expect(op.unresolved).toBe(piece);
      expect(op.variants).toEqual([]);
    }
    // With a string on one side, + joins text (as JavaScript does).
    expect(one('const N = 5;', '"a" + 1').variants).toEqual(['query Q { a(n: a1) }']);
    expect(one('const N = 5;', 'N + "0"').variants).toEqual(['query Q { a(n: 50) }']);
    expect(one('const N = 5;', '"x" + 1 + 2').variants).toEqual(['query Q { a(n: x12) }']);
    expect(one('const N = 5;', '(c ? "a" : 1) + "b"').variants).toEqual([
      'query Q { a(n: ab) }',
      'query Q { a(n: 1b) }',
    ]);
  });

  it('says when an operation has too many variants', () => {
    const pieces = Array.from({ length: 11 }, () => "${c ? 'id' : 'name'}").join(' ');
    const src =
      'export function f(c: boolean) { ' + `return \`query Q { projects { ${pieces} } }\`; }\n`;
    const [op] = extractOperations('src/x.ts', src);
    expect(op.variants).toEqual([]);
    expect(op.unresolved).toBe("c ? 'id' : 'name'");
    expect(op.tooManyVariants).toBe(true);

    // 10 pieces is 1024 variants: still fine.
    const ten = Array.from({ length: 10 }, () => "${c ? 'id' : 'name'}").join(' ');
    const [ok] = extractOperations(
      'src/x.ts',
      `export function f(c: boolean) { return \`query Q { projects { ${ten} } }\`; }\n`,
    );
    expect(ok.variants).toHaveLength(1024);
    expect(ok.tooManyVariants).toBeUndefined();

    // An ordinary unresolved piece does not say "too many".
    const [plain] = extractOperations(
      'src/x.ts',
      'function f(x: string) { return `query Q { ${x} }`; }',
    );
    expect(plain.tooManyVariants).toBeUndefined();

    const run = runValidation({ rootDir: makeRoot({ 'src/x.ts': src }) });
    expect(run.exitCode).toBe(1);
    expect(run.unresolvedCount).toBe(1);
    expect(run.lines).toContainEqual(
      `UNRESOLVED src/x.ts:1 too many variants (over 1024) at interpolation \${c ? 'id' : 'name'}`,
    );
  });

  it('scans JavaScript and other TypeScript file types in src', () => {
    const bad = 'export const q = `query Bad { projects { bogusField } }`;\n';
    const root = makeRoot({
      'src/ok.ts': VALID_OP_SRC,
      'src/a.js': bad,
      'src/b.mjs': bad,
      'src/c.cjs': bad,
      'src/d.jsx': bad,
      'src/e.tsx': bad,
      'src/f.mts': bad,
      'src/g.cts': bad,
      'src/skip.d.mts': bad,
      'src/skip.d.cts': bad,
      'src/notes.txt': bad,
    });
    const run = runValidation({ rootDir: root });
    expect(run.exitCode).toBe(1);
    expect(run.operationCount).toBe(8);
    expect(run.invalidCount).toBe(7);
    const invalidFiles = run.lines
      .filter((l) => l.startsWith('INVALID '))
      .map((l) => l.split(' ')[1].split(':')[0]);
    expect(invalidFiles).toEqual([
      'src/a.js',
      'src/b.mjs',
      'src/c.cjs',
      'src/d.jsx',
      'src/e.tsx',
      'src/f.mts',
      'src/g.cts',
    ]);
  });

  it('follows symbolic links in src without looping or reading src/generated', () => {
    const bad = 'export const q = `query Bad { projects { bogusField } }`;\n';
    const root = makeRoot({
      'src/ok.ts': VALID_OP_SRC,
      'src/generated/g.ts': bad,
      'outside/file.ts': bad,
      'outside/dir/inner.ts': bad,
    });
    const link = (target: string, rel: string): void =>
      fs.symlinkSync(target, path.join(root, rel));
    link(path.join(root, 'outside', 'file.ts'), 'src/linked-file.ts');
    link(path.join(root, 'outside', 'dir'), 'src/linked-dir');
    link(path.join(root, 'src'), 'src/loop'); // points back up: must not loop
    link(path.join(root, 'src', 'generated'), 'src/gen-link'); // generated stays skipped
    link(path.join(root, 'missing.ts'), 'src/broken.ts'); // broken link: nothing to read
    const run = runValidation({ rootDir: root });
    expect(run.exitCode).toBe(1);
    expect(run.operationCount).toBe(3);
    const invalidFiles = run.lines
      .filter((l) => l.startsWith('INVALID '))
      .map((l) => l.split(' ')[1].split(':')[0]);
    expect(invalidFiles).toEqual(['src/linked-dir/inner.ts', 'src/linked-file.ts']);
  });

  it('reads a file reached by a symbolic link and by its own path only once', () => {
    const bad = 'export const q = `query Bad { projects { bogusField } }`;\n';
    const root = makeRoot({ 'src/a.ts': bad });
    fs.symlinkSync(path.join(root, 'src', 'a.ts'), path.join(root, 'src', 'b.ts'));
    const run = runValidation({ rootDir: root });
    expect(run.exitCode).toBe(1);
    expect(run.operationCount).toBe(1);
    expect(run.invalidCount).toBe(1);
    const invalidFiles = run.lines
      .filter((l) => l.startsWith('INVALID '))
      .map((l) => l.split(' ')[1].split(':')[0]);
    expect(invalidFiles).toEqual(['src/a.ts']);
  });

  it('reads each real folder once, even through a link that points back up', () => {
    const root = makeRoot({ 'src/ok.ts': VALID_OP_SRC });
    fs.symlinkSync(path.join(root, 'src'), path.join(root, 'src', 'loop'));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const realFs = require('fs') as typeof fs;
    const readdir = jest.spyOn(realFs, 'readdirSync');
    try {
      const run = runValidation({ rootDir: root });
      expect(run.operationCount).toBe(1);
      const srcReads = readdir.mock.calls.filter(
        ([dir]) => String(dir) === fs.realpathSync(path.join(root, 'src')),
      );
      expect(srcReads).toHaveLength(1);
    } finally {
      readdir.mockRestore();
    }
  });

  it('main accepts --schema with a space or =', () => {
    expect(main(['--schema', repoSchema])).toBe(0);
    expect(main(['--schema=' + repoSchema])).toBe(0);
    expect(main(['--bogus'])).toBe(2);
    expect(main(['--schema'])).toBe(2);
  });

  it('the real client is valid against the pin', () => {
    const run = runValidation({ rootDir: repoRoot });
    expect(run.lines.filter((l) => !l.startsWith('Checked '))).toEqual([]);
    expect(run.exitCode).toBe(0);
    expect(run.invalidCount).toBe(0);
    expect(run.unresolvedCount).toBe(0);
    expect(run.operationCount).toBeGreaterThan(0);
  });

  it('the real client with the old bugs fails', () => {
    const client = fs
      .readFileSync(repoClient, 'utf8')
      .replace(/^(\s*)lastSeenAt$/gm, '$1lastSeen')
      .replace(/^(\s*)deletedCount$/gm, '$1successCount');
    const root = makeRoot({ 'src/services/graphql-client-simple.ts': client });
    const run = runValidation({ rootDir: root });
    expect(run.exitCode).toBe(1);
    const all = run.lines.join('\n');
    expect(all).toContain('Cannot query field "successCount" on type "BulkDeleteResult"');
    expect(all).toContain('Cannot query field "lastSeen" on type "Device"');
    expect(run.invalidCount).toBe(9);
  });
});
