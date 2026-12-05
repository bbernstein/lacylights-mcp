jest.mock('child_process', () => ({ spawn: jest.fn(() => ({ on: jest.fn() })) }));

import * as path from 'path';
import { spawn } from 'child_process';
import { buildNodeArgs, WEBSTORAGE_OFF_FLAG } from '../../scripts/run-tests';

// Read right after the import, so a later mock reset (e.g. clearMocks) cannot hide a spawn on load.
const spawnCallsOnLoad = jest.mocked(spawn).mock.calls.length;

const jestBin = path.join(__dirname, '..', '..', 'node_modules', '.bin', 'jest');

describe('scripts/run-tests.js (#236)', () => {
  it('does not spawn Jest when the file is required', () => {
    expect(spawnCallsOnLoad).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('uses the --no-experimental-webstorage flag', () => {
    expect(WEBSTORAGE_OFF_FLAG).toBe('--no-experimental-webstorage');
  });

  it('turns web storage off first on Node 26', () => {
    expect(buildNodeArgs(26, [])).toEqual(['--no-experimental-webstorage', jestBin]);
  });

  it('turns web storage off on Node 25', () => {
    expect(buildNodeArgs(25, [])[0]).toBe('--no-experimental-webstorage');
  });

  it('adds no Node flag below Node 25', () => {
    expect(buildNodeArgs(24, ['--coverage'])).toEqual([jestBin, '--coverage']);
  });

  it('passes extra Jest args through in order, after the jest path', () => {
    // Same args as `npm run test:contracts` after the shell strips the quotes.
    const extra = ['--testMatch=**/*.contract.test.ts', '--runInBand', '--testTimeout=30000'];
    expect(buildNodeArgs(26, extra)).toEqual(['--no-experimental-webstorage', jestBin, ...extra]);
  });

  it('does not change the args array it was given', () => {
    const extra = ['--watch'];
    buildNodeArgs(26, extra);
    expect(extra).toEqual(['--watch']);
  });

  it.each([24, 25, 26, 27])('never adds a --localstorage-file argument (Node %i)', (major) => {
    const out = buildNodeArgs(major, ['--coverage']);
    expect(out.some((a) => a.includes('--localstorage-file'))).toBe(false);
    expect(out.some((a) => a.includes('jest-localstorage'))).toBe(false);
  });
});
