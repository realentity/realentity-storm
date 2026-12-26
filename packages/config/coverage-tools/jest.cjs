const { resolve } = require("node:path");

const ROOT = resolve(__dirname, "..", "..", "..");

/**
 * M73-T2: a Jest config, measuring coverage when STORM_COVERAGE is set (unchanged otherwise). The root is the
 * repository's, so the other packages' built code (dist) counts too, against their source through its source maps:
 * an api test that runs the compiler counts for packages/steps. `own` is the package's folder (its source is measured
 * as it is), `tests` where its tests are, `suite` the folder the coverage goes to (coverage/<suite>, then merged by
 * coverage.mjs beside it).
 *
 * @param {import('jest').Config} config
 * @param {{ own: string; tests: string; suite: string }} where
 * @returns {import('jest').Config}
 */
module.exports = function withCoverage(config, { own, tests, suite }) {
  if (!process.env.STORM_COVERAGE) return config;
  const pkg = resolve(ROOT, own);
  return {
    ...config,
    rootDir: ROOT,
    roots: [resolve(pkg, tests)],
    // The package's own tsconfig: ts-jest would look for one at the root.
    transform: { ...config.transform, "^.+\\.ts$": ["ts-jest", { tsconfig: resolve(pkg, "tsconfig.json") }] },
    collectCoverage: true,
    coverageProvider: "v8",
    coverageDirectory: resolve(pkg, "coverage", suite),
    coverageReporters: ["json"],
    // The packages' built code: dist (dist/cjs for steps; never its esm copy), not the test helpers.
    collectCoverageFrom: [
      `${own}/src/**/*.ts`,
      "packages/*/dist/**/*.js",
      "!packages/*/dist/esm/**",
      "!packages/testing/**",
      "!**/*.spec.{ts,js}",
      "!**/*.d.ts",
      "!**/generated/**",
    ],
  };
};
