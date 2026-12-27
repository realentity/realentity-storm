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
  { own: "packages/shared", tests: "src", suite: "unit" },
);
