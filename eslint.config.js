import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  // web/ is the Next.js app, with its own lint config.
  { ignores: ['dist/**', 'coverage/**', 'node_modules/**', 'src/generated/**', 'web/**'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-console': 'error',
    },
  },
  {
    files: ['eslint.config.js', 'bench/**/*.ts'],
    rules: { 'no-console': 'off' },
  },
);
