const withCoverage = require("../../packages/config/coverage-tools/jest.cjs");
const withEsmDependencies = require("../../packages/config/jest/esm-dependencies.cjs");

/** @type {import('jest').Config} */
module.exports = withCoverage(
  withEsmDependencies({
    preset: "ts-jest",
    testEnvironment: "node",
    rootDir: "src",
    testRegex: ".*\.spec\.ts$",
    moduleFileExtensions: ["ts", "js", "json"],
  }),
  { own: "apps/worker", tests: "src", suite: "unit" },
);
