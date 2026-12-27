const withEsmDependencies = require("../../../packages/config/jest/esm-dependencies.cjs");

/**
 * The builder's eval with a real model (builder.eval-spec.ts), run by `pnpm eval:builder`, never in CI. M73-T8: with
 * the ES-module dependencies made CommonJS, as the api's other tests have them since pg-boss 12.
 * @type {import('jest').Config}
 */
module.exports = withEsmDependencies({
  preset: "ts-jest",
  testEnvironment: "node",
  rootDir: "..",
  testRegex: "evals/builder\\.eval-spec\\.ts$",
  moduleFileExtensions: ["ts", "js", "json"],
  globalSetup: "@realentity/storm-testing/jest-global-setup",
  globalTeardown: "@realentity/storm-testing/jest-global-teardown",
  testTimeout: 86_400_000,
});
