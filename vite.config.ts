import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { build as viteBuild, defineConfig, type Plugin } from 'vite'
import { crx } from '@crxjs/vite-plugin'
import manifest from './manifest.json' with { type: 'json' }
import { formatLocalVersionName } from './src/lib/build-version'
import {
  ALL_DYNAMIC_SCRIPT_SPECS,
  NATIVE_COMPOSER_CSS_DIST,
  NATIVE_COMPOSER_CSS_SRC,
} from './src/lib/platform-permissions'

// 仅本地开发构建需要连本地后端;商店正式构建(默认 production mode)不带这条权限。
const DEV_HOST_PERMISSION = 'http://127.0.0.1:3001/*'

function readGitBuildMeta(): { commitShort: string | null; isDirty: boolean } {
  try {
    const commitShort = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
    }).trim()
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
    }).trim()
    return {
      commitShort: commitShort || null,
      isDirty: status.length > 0,
    }
  } catch {
    return { commitShort: null, isDirty: false }
  }
}

/**
 * 动态注册脚本无法走 @crxjs/vite-plugin 的静态 content_scripts 管线（否则会生成
 * ESM loader 并暴露 web_accessible_resources）。在主包完成后逐个打成自包含 IIFE
 * 落到 dist/content-scripts/*.js，同时复制 native-composer.css。
 */
function buildDynamicContentScriptsPlugin(rootDir: string): Plugin {
  return {
    name: 'chatduel-build-dynamic-content-scripts',
    apply: 'build',
    async closeBundle() {
      const cssDest = resolve(rootDir, 'dist', NATIVE_COMPOSER_CSS_DIST)
      mkdirSync(dirname(cssDest), { recursive: true })
      copyFileSync(resolve(rootDir, NATIVE_COMPOSER_CSS_SRC), cssDest)

      for (const spec of ALL_DYNAMIC_SCRIPT_SPECS) {
        const outDir = resolve(rootDir, 'dist', dirname(spec.distJs))
        mkdirSync(outDir, { recursive: true })
        await viteBuild({
          configFile: false,
          publicDir: false,
          root: rootDir,
          resolve: {
            preserveSymlinks: true,
          },
          logLevel: 'warn',
          build: {
            outDir,
            emptyOutDir: false,
            copyPublicDir: false,
            sourcemap: false,
            minify: 'esbuild',
            rollupOptions: {
              input: resolve(rootDir, spec.srcEntry),
              output: {
                format: 'iife',
                inlineDynamicImports: true,
                entryFileNames: basename(spec.distJs),
              },
            },
          },
        })
      }
    },
  }
}

export default defineConfig(({ mode }) => {
  const isReleaseBuild = process.env.CHATDUEL_RELEASE_BUILD === '1'
  if (isReleaseBuild && mode === 'development') {
    throw new Error('正式发布构建禁止使用 development 模式')
  }

  let buildManifest: typeof manifest & { version_name?: string } =
    mode === 'development'
      ? { ...manifest, host_permissions: [...manifest.host_permissions, DEV_HOST_PERMISSION] }
      : manifest

  if (!isReleaseBuild) {
    const gitMeta = readGitBuildMeta()
    buildManifest = {
      ...buildManifest,
      version_name: formatLocalVersionName({
        baseVersion: manifest.version,
        commitShort: gitMeta.commitShort,
        isDirty: gitMeta.isDirty,
        builtAt: new Date(),
      }),
    }
  }

  return {
    resolve: {
      preserveSymlinks: true,
    },
    plugins: [
      crx({ manifest: buildManifest }),
      buildDynamicContentScriptsPlugin(import.meta.dirname),
    ],
    build: {
      rollupOptions: {
        input: {
          chat: resolve(import.meta.dirname, 'src/chat/chat.html'),
          'service-worker': resolve(import.meta.dirname, 'src/background/service-worker.ts'),
        },
      },
    },
  }
})
