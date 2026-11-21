import js from '@eslint/js'
import globals from 'globals'
import importPlugin from 'eslint-plugin-import'
import pluginVue from 'eslint-plugin-vue'
import prettier from 'eslint-config-prettier'
import tseslint from 'typescript-eslint'

const sourceFiles = ['src/**/*.{js,ts,vue}']
const configFiles = ['vite.config.js', 'vitest.config.js', 'eslint.config.mjs']
const concreteAdapters = ['./src/engine/pyodide/**/*', './src/platform/{tauri,webMock}.ts']

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'coverage/**',
      'build/**',
      'generated/**',
      'third_party/**',
      'public/third-party/**',
      'src-tauri/**',
      'engine/python/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...pluginVue.configs['flat/essential'],
  {
    files: [...sourceFiles, ...configFiles],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
        branchVersion: 'readonly',
        packageVersion: 'readonly',
      },
    },
    plugins: {
      import: importPlugin,
    },
    settings: {
      'import/parsers': {
        '@typescript-eslint/parser': ['.ts', '.tsx', '.d.ts'],
        'vue-eslint-parser': ['.vue'],
      },
      'import/extensions': ['.js', '.ts', '.vue', '.json'],
      'import/resolver': {
        typescript: {
          project: './tsconfig.json',
          alwaysTryTypes: true,
        },
        node: {
          extensions: ['.js', '.ts', '.vue', '.json'],
        },
      },
    },
    rules: {
      'no-console': 'off',
      'no-debugger': 'warn',
      'no-unused-vars': 'off',
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': 'allow-with-description',
          'ts-ignore': 'allow-with-description',
        },
      ],
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'none',
        },
      ],
      'vue/multi-word-component-names': 'off',
      'vue/no-mutating-props': 'warn',
      'vue/no-reserved-component-names': 'warn',
      'vue/no-unused-components': 'warn',
      'vue/no-use-v-if-with-v-for': 'warn',
      'vue/require-valid-default-prop': 'warn',
      'vue/require-v-for-key': 'warn',
      'vue/valid-v-for': 'warn',
      'no-prototype-builtins': 'warn',
      'import/no-cycle': ['error', { ignoreExternal: true }],
      'import/no-duplicates': 'warn',
      'import/no-self-import': 'error',
    },
  },
  prettier,
  {
    files: ['src/domain/**/*.{js,ts,vue}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'vue', message: 'Domain code must stay framework-independent.' },
            { name: 'pinia', message: 'Domain code must not depend on stores or Pinia.' },
            {
              name: '@lljj/vue3-form-naive',
              message: 'Domain code must not depend on form components.',
            },
            {
              name: '@vueform/slider',
              message: 'Domain code must not depend on form components.',
            },
          ],
          patterns: [
            { group: ['@tauri-apps/*'], message: 'Domain code must not depend on Tauri.' },
            { group: ['@lljj/*'], message: 'Domain code must not depend on form helpers.' },
            { group: ['@vueform/*'], message: 'Domain code must not depend on form helpers.' },
          ],
        },
      ],
      'import/no-restricted-paths': [
        'error',
        {
          zones: [
            {
              target: './src/domain/**/*',
              from: [
                './src/stores/**/*',
                './src/features/**/*',
                './src/components/**/*',
                ...concreteAdapters,
              ],
              message: 'Domain code must not depend on application layers or adapters.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/stores/**/*.{js,ts,vue}', 'src/features/**/*.{js,ts,vue}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@tauri-apps/*'],
              message: 'Stores and features must use platform ports instead of Tauri APIs.',
            },
          ],
        },
      ],
      'import/no-restricted-paths': [
        'error',
        {
          zones: [
            {
              target: ['./src/stores/**/*', './src/features/**/*'],
              from: concreteAdapters,
              message: 'Use engine/platform ports or facades, not concrete adapters.',
            },
          ],
        },
      ],
    },
  }
)
