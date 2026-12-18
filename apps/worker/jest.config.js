const withCoverage = require("../../packages/config/coverage-tools/jest.cjs");

/** @type {import('jest').Config} */
module.exports = withCoverage(
  {
    preset: "ts-jest",
    testEnvironment: "node",
    rootDir: "src",
    testRegex: ".*\.spec\.ts$",
    moduleFileExtensions: ["ts", "js", "json"],
  },
  { own: "apps/worker", tests: "src", suite: "unit" },
);
