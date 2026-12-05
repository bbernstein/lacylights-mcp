/**
 * Offline tests for scripts/update-go-schema.sh (npm run schema:update).
 *
 * The script pins schema/lacylights-go.graphql to a lacylights-go tag or
 * commit and records where it came from in schema/SOURCE. These tests never
 * touch the network: they point the script at a temporary local git repo
 * (GO_SCHEMA_REPO_URL) and a file:// folder laid out like
 * raw.githubusercontent.com (GO_SCHEMA_RAW_BASE).
 */
import { execFileSync, spawnSync, SpawnSyncReturns } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const scriptPath = path.resolve(__dirname, '..', '..', 'scripts', 'update-go-schema.sh');
const SCHEMA_REL = path.join('internal', 'graphql', 'schema', 'schema.graphql');
const SCHEMA_BYTES = 'type Query { ping: String }\n';

/** process.env without git variables that a git hook may set. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgsign=false',
      ...args,
    ],
    { cwd, env: cleanEnv(), encoding: 'utf8' },
  ).trim();
}

let tmp: string;
let repoDir: string;
let rawDir: string;
let commit: string;
let tagObject: string;
let outCounter = 0;

function freshOutDir(): string {
  outCounter += 1;
  const dir = path.join(tmp, `out-${outCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function prefilledOutDir(): string {
  const dir = freshOutDir();
  fs.writeFileSync(path.join(dir, 'lacylights-go.graphql'), 'old schema');
  fs.writeFileSync(path.join(dir, 'SOURCE'), 'old source');
  return dir;
}

function expectUnchanged(dir: string): void {
  expect(fs.readFileSync(path.join(dir, 'lacylights-go.graphql'), 'utf8')).toBe('old schema');
  expect(fs.readFileSync(path.join(dir, 'SOURCE'), 'utf8')).toBe('old source');
  expect(fs.readdirSync(dir).sort()).toEqual(['SOURCE', 'lacylights-go.graphql']);
}

function runScript(
  args: string[],
  outDir: string,
  rawBase: string = 'file://' + rawDir,
): SpawnSyncReturns<string> {
  return spawnSync('bash', [scriptPath, ...args], {
    env: {
      ...cleanEnv(),
      GO_SCHEMA_REPO_URL: repoDir,
      GO_SCHEMA_RAW_BASE: rawBase,
      GO_SCHEMA_OUT_DIR: outDir,
    },
    encoding: 'utf8',
  });
}

function expectedSource(tag: string): string {
  const sha = crypto.createHash('sha256').update(SCHEMA_BYTES).digest('hex');
  return (
    'repo=bbernstein/lacylights-go\n' +
    'path=internal/graphql/schema/schema.graphql\n' +
    `tag=${tag}\n` +
    `commit=${commit}\n` +
    `sha256=${sha}\n`
  );
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'go-schema-'));
  repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repoDir, path.dirname(SCHEMA_REL)), { recursive: true });
  fs.writeFileSync(path.join(repoDir, SCHEMA_REL), SCHEMA_BYTES);
  git(repoDir, ['-c', 'init.defaultBranch=main', 'init', '-q']);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-q', '-m', 'schema']);
  git(repoDir, ['tag', '-a', 'v9.9.9', '-m', 'annotated']);
  git(repoDir, ['tag', 'v9.9.8']);
  commit = git(repoDir, ['rev-parse', 'HEAD']);
  tagObject = git(repoDir, ['rev-parse', 'v9.9.9']);

  rawDir = path.join(tmp, 'raw');
  fs.mkdirSync(path.join(rawDir, commit, path.dirname(SCHEMA_REL)), { recursive: true });
  fs.writeFileSync(path.join(rawDir, commit, SCHEMA_REL), SCHEMA_BYTES);
  // Also serve the file under the annotated tag object's id, so a script that
  // wrongly records the tag object still downloads and is caught by the
  // commit= line in SOURCE, not by a failed download.
  fs.mkdirSync(path.join(rawDir, tagObject, path.dirname(SCHEMA_REL)), { recursive: true });
  fs.writeFileSync(path.join(rawDir, tagObject, SCHEMA_REL), SCHEMA_BYTES);
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('scripts/update-go-schema.sh', () => {
  it('records the peeled commit for an annotated tag', () => {
    // Sanity: the annotated tag object is not the commit it points at.
    expect(tagObject).not.toBe(commit);
    const out = freshOutDir();
    const r = runScript(['v9.9.9'], out);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(out, 'lacylights-go.graphql'), 'utf8')).toBe(SCHEMA_BYTES);
    expect(fs.readFileSync(path.join(out, 'SOURCE'), 'utf8')).toBe(expectedSource('v9.9.9'));
    expect(fs.readdirSync(out).sort()).toEqual(['SOURCE', 'lacylights-go.graphql']);
    expect(r.stdout).toContain(`Pinned schema to v9.9.9 (${commit}) sha256 `);
  });

  it('records the commit for a lightweight tag', () => {
    const out = freshOutDir();
    const r = runScript(['v9.9.8'], out);
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(out, 'lacylights-go.graphql'), 'utf8')).toBe(SCHEMA_BYTES);
    expect(fs.readFileSync(path.join(out, 'SOURCE'), 'utf8')).toBe(expectedSource('v9.9.8'));
  });

  it('pins by full commit sha with an empty tag', () => {
    const out = freshOutDir();
    const r = runScript([commit], out);
    expect(r.status).toBe(0);
    const source = fs.readFileSync(path.join(out, 'SOURCE'), 'utf8');
    expect(source).toBe(expectedSource(''));
    expect(source).toContain('tag=\n');
    expect(source).toContain(`commit=${commit}\n`);
  });

  it('leaves files unchanged when the tag is unknown or the download fails', () => {
    // Unknown tag.
    const out = prefilledOutDir();
    const unknown = runScript(['v0.0.0-missing'], out);
    expect(unknown.status).not.toBe(0);
    expect(unknown.stderr).toContain('unknown tag');
    expectUnchanged(out);

    // Download fails: the raw folder has no file for the commit.
    const emptyRaw = path.join(tmp, 'raw-empty');
    fs.mkdirSync(emptyRaw, { recursive: true });
    const missing = runScript(['v9.9.9'], out, 'file://' + emptyRaw);
    expect(missing.status).not.toBe(0);
    expectUnchanged(out);

    // Download "succeeds" but the file is empty (0 bytes).
    const zeroRaw = path.join(tmp, 'raw-zero');
    fs.mkdirSync(path.join(zeroRaw, commit, path.dirname(SCHEMA_REL)), { recursive: true });
    fs.writeFileSync(path.join(zeroRaw, commit, SCHEMA_REL), '');
    const empty = runScript(['v9.9.9'], out, 'file://' + zeroRaw);
    expect(empty.status).not.toBe(0);
    expectUnchanged(out);
  });

  it('rejects a tag with pattern characters', () => {
    // As a git ls-remote glob, v9.9.* would match both test tags.
    const out = prefilledOutDir();
    const glob = runScript(['v9.9.*'], out);
    expect(glob.status).toBe(2);
    expectUnchanged(out);

    const slash = runScript(['v9.9.9/x'], out);
    expect(slash.status).toBe(2);
    expectUnchanged(out);
  });

  it('accepts an uppercase commit id and explains a short one', () => {
    const upper = freshOutDir();
    const r = runScript([commit.toUpperCase()], upper);
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(upper, 'SOURCE'), 'utf8')).toBe(expectedSource(''));

    const out = prefilledOutDir();
    const short = runScript([commit.slice(0, 7)], out);
    expect(short.status).toBe(1);
    expect(short.stderr).toContain(`unknown tag: ${commit.slice(0, 7)}`);
    expect(short.stderr).toContain('full 40-character');
    expectUnchanged(out);

    // A tag that is not all hex gets no commit hint.
    const missing = runScript(['v0.0.0-missing'], out);
    expect(missing.stderr).not.toContain('40-character');
  });

  it('ignores a SCHEMA_DIR set for another tool', () => {
    // A generic SCHEMA_DIR in the shell must not move where the pin is written.
    const decoy = freshOutDir();
    const out = freshOutDir();
    const saved = process.env.SCHEMA_DIR;
    process.env.SCHEMA_DIR = decoy;
    try {
      const r = runScript(['v9.9.9'], out);
      expect(r.status).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.SCHEMA_DIR;
      else process.env.SCHEMA_DIR = saved;
    }
    expect(fs.readFileSync(path.join(out, 'lacylights-go.graphql'), 'utf8')).toBe(SCHEMA_BYTES);
    expect(fs.readdirSync(decoy)).toEqual([]);
  });

  it('writes to the repo schema folder even when CDPATH is set', () => {
    // npm runs `bash scripts/update-go-schema.sh` from the repo root. With
    // CDPATH set, a plain `cd scripts` prints the folder it found; that text
    // must not end up in the output path.
    const fakeRoot = path.join(tmp, 'cdpath-repo');
    fs.mkdirSync(path.join(fakeRoot, 'scripts'), { recursive: true });
    fs.copyFileSync(scriptPath, path.join(fakeRoot, 'scripts', 'update-go-schema.sh'));
    const env: NodeJS.ProcessEnv = {
      ...cleanEnv(),
      GO_SCHEMA_REPO_URL: repoDir,
      GO_SCHEMA_RAW_BASE: 'file://' + rawDir,
      CDPATH: '.',
    };
    delete env.GO_SCHEMA_OUT_DIR;
    const r = spawnSync('bash', ['scripts/update-go-schema.sh', 'v9.9.9'], {
      cwd: fakeRoot,
      env,
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    const schemaDir = path.join(fakeRoot, 'schema');
    expect(fs.readFileSync(path.join(schemaDir, 'lacylights-go.graphql'), 'utf8')).toBe(
      SCHEMA_BYTES,
    );
    expect(fs.readFileSync(path.join(schemaDir, 'SOURCE'), 'utf8')).toBe(expectedSource('v9.9.9'));
    expect(fs.readdirSync(path.join(fakeRoot, 'scripts'))).toEqual(['update-go-schema.sh']);
  });

  it('rejects a missing or extra argument', () => {
    const out = prefilledOutDir();
    const none = runScript([], out);
    expect(none.status).toBe(2);
    expect(none.stderr).toContain('usage');

    const two = runScript(['v9.9.9', 'v9.9.8'], out);
    expect(two.status).toBe(2);
    expectUnchanged(out);
  });
});
