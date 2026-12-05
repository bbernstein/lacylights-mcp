/**
 * Checks that the GraphQL operation check (npm run validate:graphql) is wired
 * into CI, so it cannot be dropped by accident.
 *
 * - status-checks.yml must run it in a job, and the required
 *   "All Checks Passed" job must wait for that job and fail when it fails.
 * - contract-tests.yml must also run it against go main, as a warning only.
 * - package.json must keep the two npm scripts.
 *
 * These are plain text checks with regexes (no YAML library), so they only
 * look at the lines that matter.
 */
import * as fs from 'fs';
import * as path from 'path';

const repoRoot = path.resolve(__dirname, '..', '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
}

/**
 * Returns the text of one top-level job block (indented 2 spaces under
 * `jobs:`), from its `<id>:` line up to the next job id or the end of file.
 */
function jobBlock(yaml: string, id: string): string {
  const lines = yaml.split('\n');
  const start = lines.findIndex((line) => line === `  ${id}:`);
  if (start === -1) {
    return '';
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i]) || /^\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

/** Returns the text of one step block (from `- name: <name>` to the next step). */
function stepBlock(yaml: string, name: string): string {
  const lines = yaml.split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  if (start === -1) {
    return '';
  }
  const indent = lines[start].indexOf('-');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      continue;
    }
    const lineIndent = line.length - line.trimStart().length;
    if (lineIndent <= indent) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

describe('CI wiring for validate:graphql', () => {
  const statusChecks = read('.github/workflows/status-checks.yml');
  const contractTests = read('.github/workflows/contract-tests.yml');

  it('status-checks runs validate:graphql', () => {
    const block = jobBlock(statusChecks, 'validate-graphql');
    expect(block).not.toBe('');
    expect(block).toContain('name: Validate GraphQL Operations');
    expect(block).toMatch(/run: npm run validate:graphql\s*$/m);
  });

  it('All Checks Passed waits for and fails on validate-graphql', () => {
    const block = jobBlock(statusChecks, 'all-checks');
    expect(block).toContain('name: All Checks Passed');
    const needs = block.match(/^\s*needs:\s*\[([^\]]*)\]/m);
    expect(needs).not.toBeNull();
    const needed = (needs as RegExpMatchArray)[1].split(',').map((s) => s.trim());
    expect(needed).toContain('validate-graphql');
    expect(block).toContain('needs.validate-graphql.result }}" == "failure"');
  });

  it('contract tests warn on go main drift', () => {
    const step = stepBlock(contractTests, 'Check MCP operations against go main (drift warning)');
    expect(step).not.toBe('');
    expect(step).toContain(
      'npm run validate:graphql -- --schema backend/internal/graphql/schema/schema.graphql',
    );
    expect(step).toMatch(/^\s*continue-on-error: true\s*$/m);
  });

  it('package scripts are wired', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts['schema:update']).toBe('bash scripts/update-go-schema.sh');
    expect(pkg.scripts['validate:graphql']).toBe('tsx scripts/validate-graphql-ops.ts');
  });
});
