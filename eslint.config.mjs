/* [E-06] lint 硬门禁：no-undef 与 no-unused-vars 均为 error，配合 npm run lint 的 --max-warnings 0 零告警门禁。
 * [B11/SOL-126 + SOL-131] .mjs 单元测试纳入 ESM 覆盖；no-unused-vars 收紧 args:'after-used' 与 caughtErrors:'all'（_ 前缀豁免）。 */
const nodeGlobals = { process: 'readonly', Buffer: 'readonly', console: 'readonly', URL: 'readonly', URLSearchParams: 'readonly', AbortController: 'readonly', AbortSignal: 'readonly', fetch: 'readonly', structuredClone: 'readonly', TextDecoder: 'readonly', TextEncoder: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly', require: 'readonly', module: 'writable', exports: 'writable', __dirname: 'readonly', __filename: 'readonly' };
const browserGlobals = { window: 'readonly', document: 'readonly', navigator: 'readonly', localStorage: 'readonly', location: 'readonly', console: 'readonly', process: 'readonly', Buffer: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly', requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly', fetch: 'readonly', indexedDB: 'readonly', caches: 'readonly', Response: 'readonly', URL: 'readonly', URLSearchParams: 'readonly', AbortController: 'readonly', AbortSignal: 'readonly', MutationObserver: 'readonly', IntersectionObserver: 'readonly', ResizeObserver: 'readonly', CustomEvent: 'readonly', Event: 'readonly', matchMedia: 'readonly', getComputedStyle: 'readonly', crypto: 'readonly', Worker: 'readonly', File: 'readonly', FileReader: 'readonly' };
export default [
  {
    files: ['main.js', 'preload.js', 'scripts/**/*.js'],
    ignores: ['scripts/pwa-sw.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: nodeGlobals },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'all', caughtErrorsIgnorePattern: '^_' }],
    },
  },
  {
    /* Service Worker（scripts/pwa-sw.js）：worker 全局，非 CJS 非 ESM */
    files: ['scripts/pwa-sw.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'script',
      globals: { self: 'readonly', clients: 'readonly', caches: 'readonly', skipWaiting: 'readonly', Response: 'readonly', fetch: 'readonly', console: 'readonly', setInterval: 'readonly', indexedDB: 'readonly' },
    },
    rules: { 'no-undef': 'error', 'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'all', caughtErrorsIgnorePattern: '^_' }] },
  },
  {
    files: ['src/js/**/*.js'],
    ignores: ['src/js/workers/**'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: browserGlobals },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'all', caughtErrorsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['src/js/workers/**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { self: 'readonly', postMessage: 'writable', onmessage: 'writable', console: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly' },
    },
    rules: { 'no-undef': 'error', 'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'all', caughtErrorsIgnorePattern: '^_' }] },
  },
  {
    files: ['test/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: Object.assign({}, nodeGlobals, { window: 'readonly', document: 'readonly' }) },
    rules: { 'no-undef': 'error', 'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'all', caughtErrorsIgnorePattern: '^_' }] },
  },
  {
    /* [B11/SOL-126] ESM 单元测试 .test.mjs 单独以 module 作用域纳入与 .js 相同的 error 规则覆盖 */
    files: ['test/**/*.mjs'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: Object.assign({}, nodeGlobals, { window: 'readonly', document: 'readonly' }) },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'all', caughtErrorsIgnorePattern: '^_' }],
    },
  },
  { ignores: ['node_modules/', 'release/', 'dist/', 'docs-site/', 'src-tauri/', 'src/vendor/', 'test-results/'] },
];
