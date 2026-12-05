jest.mock('child_process', () => ({ spawn: jest.fn(() => ({ on: jest.fn() })) }));

import * as path from 'path';
import { spawn } from 'child_process';
import { buildNodeArgs, main, WEBSTORAGE_OFF_FLAG } from '../../scripts/run-tests';

const repoRoot = path.join(__dirname, '..', '..');
const nodeMajor = parseInt(process.version.slice(1).split('.')[0], 10);

describe('scripts/run-tests.js main() (#236)', () => {
  const realArgv = process.argv;
  let exitSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.mocked(spawn).mockClear();
    process.argv = ['node', 'scripts/run-tests.js', '--coverage', '--runInBand'];
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    process.argv = realArgv;
    exitSpy.mockRestore();
  });

  function runMainAndGetExitHandler(): (code: number | null) => void {
    main();
    const child = jest.mocked(spawn).mock.results[0].value as { on: jest.Mock };
    const exitCall = child.on.mock.calls.find(([event]) => event === 'exit');
    expect(exitCall).toBeDefined();
    return exitCall![1];
  }

  it('starts Jest with the same Node binary, the built args, and the repo root as cwd', () => {
    main();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      buildNodeArgs(nodeMajor, ['--coverage', '--runInBand']),
      { stdio: 'inherit', cwd: repoRoot }
    );
  });

  it('passes the web storage flag to Jest only when this Node is 25 or newer', () => {
    main();
    const args = jest.mocked(spawn).mock.calls[0][1] as string[];
    if (nodeMajor >= 25) {
      expect(args[0]).toBe(WEBSTORAGE_OFF_FLAG);
    } else {
      expect(args).not.toContain(WEBSTORAGE_OFF_FLAG);
    }
  });

  it("exits with Jest's exit code", () => {
    const onExit = runMainAndGetExitHandler();
    onExit(3);
    expect(exitSpy).toHaveBeenCalledWith(3);
  });

  it('exits with 0 when Jest passes', () => {
    const onExit = runMainAndGetExitHandler();
    onExit(0);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('exits with 1 when Jest exits without a code (killed by a signal)', () => {
    const onExit = runMainAndGetExitHandler();
    onExit(null);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

describe('the web storage flag on the running Node (#236)', () => {
  it('is accepted by this Node and leaves localStorage undefined', () => {
    const { spawnSync } = jest.requireActual<typeof import('child_process')>('child_process');
    // Drop NODE_OPTIONS so loaders or a debugger from the developer's shell can't add their own output.
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const result = spawnSync(
      process.execPath,
      [WEBSTORAGE_OFF_FLAG, '-e', 'process.stdout.write(typeof globalThis.localStorage)'],
      { encoding: 'utf8', env }
    );
    // No "bad option" error and no storage warning; other stderr text is not this test's concern.
    expect(result.stderr).not.toMatch(/bad option|localstorage|webstorage/i);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('undefined');
  });
});
