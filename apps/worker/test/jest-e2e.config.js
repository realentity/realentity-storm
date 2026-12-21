const withCoverage = require("../../../packages/config/coverage-tools/jest.cjs");
const withEsmDependencies = require("../../../packages/config/jest/esm-dependencies.cjs");

/** @type {import('jest').Config} */
const config = {
  preset: "ts-jest",
  testEnvironment: "node",
  rootDir: ".",
  testRegex: ".e2e-spec.ts$",
  moduleFileExtensions: ["ts", "js", "json"],
  globalSetup: "@realentity/storm-testing/jest-global-setup",
  globalTeardown: "@realentity/storm-testing/jest-global-teardown",
  testTimeout: 60000,
};

module.exports = withCoverage(withEsmDependencies(config), { own: "apps/worker", tests: "test", suite: "e2e" });
