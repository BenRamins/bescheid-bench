import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'data/**',
      'node_modules/**',
      'vendor/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: {
        // Node 22 runtime globals used across src/ and scripts/.
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        URL: 'readonly',
        AbortSignal: 'readonly',
        TextEncoder: 'readonly',
        TextDecoder: 'readonly',
        Buffer: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        structuredClone: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  {
    // The offline guard (R8.T1). A CommonJS preload, because `--require` is the
    // only hook that runs before anything else the process imports — which is
    // the whole point of it. It is not part of the build, is never imported by
    // `src/`, and its `require` calls are correct for what it is.
    files: ['.offline/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { require: 'readonly', module: 'readonly', globalThis: 'readonly', URL: 'readonly' },
    },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    // The one browser-served script the console's static root carries — a
    // plain classic script (no bundler, no build step; PRD § Dependencies),
    // so it gets its own tiny global set instead of the Node globals above.
    files: ['src/console/public/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: {
        fetch: 'readonly',
        console: 'readonly',
        document: 'readonly',
        location: 'readonly',
        TextDecoder: 'readonly',
      },
    },
  },
);
