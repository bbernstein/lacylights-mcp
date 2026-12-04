#!/usr/bin/env node
/**
 * Test runner script that starts Jest in a child `node` process.
 *
 * Node.js 25+ turns on a built-in localStorage that is stored in a SQLite
 * file. Pointing every Jest worker at one shared storage file caused random
 * "database is locked" failures (#236). No test uses localStorage, so on
 * Node 25+ this script turns it off with --no-experimental-webstorage.
 */

const { spawn } = require('child_process');
const path = require('path');

const WEBSTORAGE_OFF_FLAG = '--no-experimental-webstorage';

/**
 * Build the arguments for the `node` process that runs Jest.
 * Returns a new array; the `args` array passed in is not changed.
 *
 * @param {number} nodeMajor Major version of the Node.js running the tests.
 * @param {string[]} args Extra Jest arguments, passed through in order.
 * @returns {string[]} Node flags, then the Jest bin path, then `args`.
 */
function buildNodeArgs(nodeMajor, args) {
  const jestPath = path.join(__dirname, '..', 'node_modules', '.bin', 'jest');
  const nodeFlags = nodeMajor >= 25 ? [WEBSTORAGE_OFF_FLAG] : [];
  return [...nodeFlags, jestPath, ...args];
}

function main() {
  const nodeMajor = parseInt(process.version.slice(1).split('.')[0], 10);
  const nodeArgs = buildNodeArgs(nodeMajor, process.argv.slice(2));

  const child = spawn('node', nodeArgs, {
    stdio: 'inherit',
    cwd: path.join(__dirname, '..'),
  });

  child.on('exit', (code) => {
    process.exit(code ?? 1);
  });
}

if (require.main === module) {
  main();
}

module.exports = { buildNodeArgs, WEBSTORAGE_OFF_FLAG };
