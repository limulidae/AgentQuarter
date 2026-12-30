import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['dist', 'dist-server', 'node_modules', 'data', 'release', '.package-cache', 'site'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { rules: { '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }] } },
  {
    files: ['src/**/*.{ts,tsx}', 'office/**/*.{ts,tsx}', 'ui/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    rules: { ...reactHooks.configs.recommended.rules },
  },
  {
    // An office knows the company through the protocol only. The same rule
    // is a test (tests/office-boundary.test.ts); this one says it early.
    files: ['office/**/*.{ts,tsx}', 'ui/**/*.{ts,tsx}', 'protocol/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/server/**', '**/shared/**', '**/src/**'],
              message: 'An office may only use protocol/ and ui/. See protocol/SPEC.md.',
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      'protocol/**/*.ts',
      'examples/**/*.mjs',
      'server/**/*.ts',
      'tests/**/*.{ts,mjs}',
      'shared/**/*.ts',
      'scripts/**/*.mjs',
    ],
    languageOptions: { globals: globals.node },
  },
);
