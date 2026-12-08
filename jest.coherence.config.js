/**
 * Single-project (Android preset) runner for the network coherence acceptance
 * harness. It writes the raw-callback / alignment / report artifacts under
 * `artifacts/` and is the entry point used by `scripts/verify-coherence.sh`.
 *
 * The default jest.config.js runs every spec under src once per iOS, Android
 * and Web project; this config runs only the coherence spec once so the
 * on-disk evidence reflects a single deterministic 200x2 run.
 *
 * @format
 */

const baseConfig = require('./jest.config.js');

const androidProject = baseConfig.projects.find(
  (project) => project.preset === 'jest-expo/android',
);

process.env.NETINFO_WRITE_ARTIFACTS = '1';

module.exports = {
  ...androidProject,
  rootDir: __dirname,
  testMatch: ['<rootDir>/src/__tests__/networkCoherence.spec.ts'],
  testTimeout: 120000,
};
