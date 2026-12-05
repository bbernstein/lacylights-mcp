module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  // Note: Node.js 25+ turns on a built-in localStorage. scripts/run-tests.js (used by all npm test* scripts) turns it
  // off with --no-experimental-webstorage: one localStorage file shared by workers caused "database is locked" (#236).
  roots: ['<rootDir>/src', '<rootDir>/tests'],
  testMatch: ['**/__tests__/**/*.ts', '**/?(*.)+(spec|test).ts', '!**/*.contract.test.ts'],
  testPathIgnorePatterns: ['/node_modules/'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/index.ts', // Main entry point often has minimal logic to test
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov', 'html'],
  coverageThreshold: {
    global: {
      branches: 58,
      functions: 81,
      lines: 74,
      statements: 74,
    },
  },
  setupFilesAfterEnv: ['<rootDir>/tests/setup.ts'],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
  transform: {
    '^.+\\.ts$': 'ts-jest',
  },
  testTimeout: 10000,
};