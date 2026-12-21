/**
 * M73-T4: dependencies published as ES modules only (pg-boss 12 and what it imports), which Jest 29 can't load into the
 * CommonJS tests. ts-jest turns them into CommonJS; every other dependency is left as it is. Node loads them from the
 * built apps itself (require of an ES module, Node 22.12 and later).
 */
const ESM_ONLY = ["pg-boss", "serialize-error", "non-error", "rrule-temporal", "temporal-spec"];

const JS = {
  // Only under node_modules: the workspace packages' built code (dist) is CommonJS already.
  "[/\\\\]node_modules[/\\\\].+\\.js$": [
    "ts-jest",
    { tsconfig: { allowJs: true, module: "commonjs", target: "es2022", esModuleInterop: true }, isolatedModules: true },
  ],
};

/**
 * @param {import('jest').Config} config
 * @returns {import('jest').Config}
 */
module.exports = function withEsmDependencies(config) {
  return {
    ...config,
    transform: { "^.+\\.ts$": "ts-jest", ...config.transform, ...JS },
    // pnpm's layout: node_modules/.pnpm/<name>@<version>/node_modules/<name>/…
    transformIgnorePatterns: [`node_modules/(?!(\\.pnpm/)?(${ESM_ONLY.join("|")})[@/])`],
  };
};
