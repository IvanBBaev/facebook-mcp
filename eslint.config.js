import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import importX from 'eslint-plugin-import-x';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

const LAYER_MESSAGES = {
  core: 'core is layer 0 — it must not import from api/, mcp/, tools/, cli/ or server/.',
  api: 'api is layer 1 — it must not import from mcp/, tools/, cli/ or server/.',
  mcp: 'mcp is layer 2 — it must not import from tools/, cli/ or server/.',
  tools: 'tools is layer 3, next to cli/ — it must not import from cli/ or server/.',
  cli: 'cli is layer 3, next to tools/ — it must not import from tools/ or server/.',
  server: 'server is layer 4 — only src/index.ts, its entry facade, sits above it.',
};

const TEST_SUPPORT_MESSAGE =
  'src/testing/ and src/core/fakes/ are test support and are not published — production code must not import them.';

const SDK_MESSAGE =
  'Only server/ and mcp/transport.ts may import @modelcontextprotocol/sdk — reach the protocol through them.';

/** The entry facade: importing it starts from the top, so no layer may. */
const ENTRY = './src/index.ts';

/** import-x zones: each target directory may not import from the `from` list. */
const LAYER_ZONES = [
  {
    target: './src/core',
    from: ['./src/api', './src/mcp', './src/tools', './src/cli', './src/server', ENTRY],
    message: LAYER_MESSAGES.core,
  },
  {
    target: './src/api',
    from: ['./src/mcp', './src/tools', './src/cli', './src/server', ENTRY],
    message: LAYER_MESSAGES.api,
  },
  {
    target: './src/mcp',
    from: ['./src/tools', './src/cli', './src/server', ENTRY],
    message: LAYER_MESSAGES.mcp,
  },
  {
    target: './src/tools',
    from: ['./src/cli', './src/server', ENTRY],
    message: LAYER_MESSAGES.tools,
  },
  {
    target: './src/cli',
    from: ['./src/tools', './src/server', ENTRY],
    message: LAYER_MESSAGES.cli,
  },
  { target: './src/server', from: ENTRY, message: LAYER_MESSAGES.server },
];

/** Production code only (see TEST_FILES): no test support in the package. */
const TEST_SUPPORT_ZONE = {
  target: './src',
  from: ['./src/testing', './src/core/fakes'],
  message: TEST_SUPPORT_MESSAGE,
};

/** Files that are not published: tests, helpers, fakes and spawn fixtures. */
const TEST_FILES = [
  'src/**/*.test.ts',
  'src/**/*.spawn-fixture.ts',
  'src/testing/**/*.ts',
  'src/core/fakes/**/*.ts',
];

/**
 * Matches a relative import that reaches into a `server/` directory — the
 * string-based twin of the server/ zone (see the note on the blocks below).
 */
const RELATIVE_SERVER_IMPORT = '^\\.{1,2}/(?:.*/)?server/';

/** Pattern entries of the production-only bans (the last block group below). */
const NO_SDK = {
  regex: '^@modelcontextprotocol/sdk(?:/|$)',
  message: SDK_MESSAGE,
};
const NO_TEST_SUPPORT = {
  regex: '^\\.{1,2}/(?:.*/)?(?:testing|fakes)/',
  message: TEST_SUPPORT_MESSAGE,
};

/**
 * One string-based no-restricted-imports block: `globs` plus the relative
 * server/ regex, all reported with the layer's message. Every restricted layer
 * sits below server/, so every block forbids it.
 */
function restrictImports(files, message, globs) {
  return {
    files,
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: globs, message },
            { regex: RELATIVE_SERVER_IMPORT, message },
          ],
        },
      ],
    },
  };
}

export default tseslint.config(
  // `.claude/` is the local-only AI harness; agent worktrees checked out under
  // it carry their own build/ trees and must never fail this repo's lint.
  { ignores: ['build/', 'coverage/', 'node_modules/', 'docs/', '.claude/'] },

  js.configs.recommended,

  // Type-checked rules for the TypeScript source. Scoped to src/ so plain-JS
  // config/bin files stay on the syntax-only ruleset.
  {
    files: ['src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: { ...globals.node },
    },
    rules: {
      // A forgotten await in an async handler silently drops errors.
      '@typescript-eslint/no-floating-promises': 'error',
      // stderr-only logging discipline: stdout is the stdio JSON-RPC channel,
      // so console.log/info/debug (which write to stdout) are forbidden in the
      // server source; console.warn/error (stderr) remain allowed.
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },

  // node:test's top-level test()/describe() return a promise the runner itself
  // manages; not awaiting them is the intended idiom, so this rule would only
  // produce noise in colocated *.test.ts files.
  {
    files: ['src/**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-floating-promises': 'off',
    },
  },

  // Layer boundaries — core <- api <- mcp <- { tools, cli } <- server — as
  // import-x path zones: a target directory may not import *from* the listed
  // directories. tools/ and cli/ (operator subcommands such as setup-token) are
  // siblings: both build on core/, api/ and mcp/, neither imports the other.
  // server/ (the process entry and wiring) is the top layer and may import every
  // layer; src/index.ts is its entry facade, which nothing below may import.
  {
    files: ['src/**/*.ts'],
    plugins: { 'import-x': importX },
    settings: {
      'import-x/resolver-next': [
        createTypeScriptImportResolver({ project: './tsconfig.json' }),
      ],
    },
    rules: {
      'import-x/no-restricted-paths': ['error', { zones: LAYER_ZONES }],
    },
  },

  // Production code also stays off the test support. Flat config replaces (does
  // not merge) rule options per file, so this restates the layer zones.
  {
    files: ['src/**/*.ts'],
    ignores: TEST_FILES,
    rules: {
      'import-x/no-restricted-paths': [
        'error',
        { zones: [...LAYER_ZONES, TEST_SUPPORT_ZONE] },
      ],
    },
  },

  // The same layer map expressed with string-based no-restricted-imports, so
  // enforcement never depends on module resolution. server/ is unrestricted —
  // it may import from every lower layer. server/ is matched with a regex on
  // RELATIVE specifiers only, because mcp/ legitimately imports the SDK's
  // `@modelcontextprotocol/sdk/server/*`, which a `**/server/**` glob would hit.
  restrictImports(['src/core/**/*.ts'], LAYER_MESSAGES.core, [
    '**/api/**',
    '**/mcp/**',
    '**/tools/**',
    '**/cli/**',
  ]),
  restrictImports(['src/api/**/*.ts'], LAYER_MESSAGES.api, [
    '**/mcp/**',
    '**/tools/**',
    '**/cli/**',
  ]),
  restrictImports(['src/mcp/**/*.ts'], LAYER_MESSAGES.mcp, ['**/tools/**', '**/cli/**']),
  restrictImports(['src/tools/**/*.ts'], LAYER_MESSAGES.tools, ['**/cli/**']),
  restrictImports(['src/cli/**/*.ts'], LAYER_MESSAGES.cli, ['**/tools/**']),

  // Two bans for production code, under the typescript-eslint twin of the rule so
  // that they add to the per-layer blocks above instead of replacing them. The MCP
  // SDK (types included) stays behind server/ and mcp/transport.ts, so the move to
  // SDK v2 touches those files only. Test support is the string twin of its zone.
  {
    files: ['src/**/*.ts'],
    ignores: TEST_FILES,
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        { patterns: [NO_SDK, NO_TEST_SUPPORT] },
      ],
    },
  },
  {
    files: ['src/server/**/*.ts', 'src/mcp/transport.ts'],
    ignores: TEST_FILES,
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        { patterns: [NO_TEST_SUPPORT] },
      ],
    },
  },

  // Plain JS/MJS (this config, the bin launcher, future scripts): syntax-only.
  {
    files: ['**/*.js', '**/*.mjs'],
    extends: [...tseslint.configs.recommended],
    languageOptions: { globals: { ...globals.node } },
  },

  prettier,
);
