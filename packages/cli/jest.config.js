module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  // Increased to accommodate kernel-client timeout test which involves a 5-second
  // kernel operation timeout plus process teardown overhead.
  testTimeout: 20000,
  transform: {
    "^.+\\.tsx?$": [
      "ts-jest",
      {
        tsconfig: {
          rootDir: ".",
        },
      },
    ],
    "node_modules[/\\\\].*commander[/\\\\].+\\.m?js$": [
      "ts-jest",
      {
        diagnostics: false,
        tsconfig: {
          allowJs: true,
          module: "commonjs",
          target: "es2022",
        },
      },
    ],
  },
  transformIgnorePatterns: ["node_modules[/\\\\](?!.*commander[/\\\\])"],
  moduleNameMapper: {
    "^chalk$": "<rootDir>/test-support/chalk.ts",
  },
  moduleFileExtensions: ["ts", "tsx", "js", "jsx", "json", "node"],
};
