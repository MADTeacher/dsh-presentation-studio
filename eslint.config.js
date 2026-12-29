import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/.vite/**',
      '**/test-results/**',
      '**/playwright-report/**',
      'spikes/**',
      // Eval local run-dirs (T6.1): generated deck exports contain vendored reveal.js bundles.
      'eval/runs/**',
      // Generated export assets and intentionally defective fixtures.
      'fixtures/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        URL: 'readonly',
      },
    },
  },
);
