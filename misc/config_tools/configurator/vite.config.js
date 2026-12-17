import path from 'path'
import child_process from 'child_process'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

let versionMatcher = /release_([\d.]+)/

let branchVersion = child_process.execSync('git rev-parse --abbrev-ref HEAD').toString()
if (versionMatcher.test(branchVersion)) {
  branchVersion = versionMatcher.exec(branchVersion)[1].toString()
} else {
  branchVersion = 'latest'
}

const packageVersion = child_process.execSync('git describe --dirty')
const coverageEnabled = process.env.VITE_COVERAGE === 'true'
console.log('branchVersion: ' + branchVersion)
console.log('packageVersion: ' + packageVersion)

async function istanbulPlugin() {
  return (await import('vite-plugin-istanbul')).default({
    include: ['src/**/*.js', 'src/**/*.ts', 'src/**/*.vue'],
    exclude: ['node_modules/**', 'tests/**'],
    extension: ['.js', '.ts', '.vue'],
    requireEnv: false,
    forceBuildInstrument: true,
  })
}

// https://vitejs.dev/config/
export default defineConfig(async () => {
  return {
    base: './',
    plugins: [vue(), coverageEnabled && (await istanbulPlugin())].filter(Boolean),
    worker: {
      // The engine worker imports Pyodide as an ES module.
      format: 'es',
      // config.plugins do not apply to worker bundles in a build, so the
      // engine worker gets its own instrumentation in coverage builds.
      plugins: () => [coverageEnabled && istanbulPlugin()],
      rollupOptions: {
        external: ['/third-party/pyodide/pyodide.mjs'],
      },
    },
    resolve: {
      alias: { '@': path.resolve(__dirname, 'src') },
      extensions: ['.mjs', '.js', '.ts', '.jsx', '.tsx', '.json', '.vue'],
    },
    css: {
      preprocessorOptions: {
        scss: {
          // Bootstrap 5 still uses Sass features that Dart Sass deprecates
          // (@import, global built-ins, colour functions, if()). Those
          // warnings are Bootstrap's to fix. Other warnings from this
          // project's own stylesheets still print, and
          // tests/frontend/styles.spec.js keeps @import out of them.
          quietDeps: true,
          silenceDeprecations: ['import'],
        },
      },
    },
    build: {
      outDir: path.resolve(__dirname, 'dist'),
      sourcemap: coverageEnabled,
      // A desktop application loads its bundle from disk, so one large
      // chunk costs no network time; the default 500 kB limit is for sites.
      chunkSizeWarningLimit: 3000,
      rollupOptions: {
        external: ['/third-party/pyodide/pyodide.mjs'],
      },
    },
    define: {
      branchVersion: JSON.stringify(branchVersion),
      packageVersion: JSON.stringify(packageVersion.toString()),
    },
  }
})
