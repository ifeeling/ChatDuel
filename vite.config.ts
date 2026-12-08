import { execFileSync } from 'node:child_process'
import { defineConfig } from 'vite'
import { crx } from '@crxjs/vite-plugin'
import { resolve } from 'path'
import manifest from './manifest.json' with { type: 'json' }
import { formatLocalVersionName } from './src/lib/build-version'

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
    plugins: [crx({ manifest: buildManifest })],
    build: {
      rollupOptions: {
        input: {
          chat: resolve(import.meta.dirname, 'src/chat/chat.html'),
          'service-worker': resolve(import.meta.dirname, 'src/background/service-worker.ts'),
          'content-chatgpt': resolve(import.meta.dirname, 'src/content-scripts/chatgpt-content.ts'),
          'content-chatgpt-page': resolve(import.meta.dirname, 'src/content-scripts/chatgpt-page-world.ts'),
          'content-gemini': resolve(import.meta.dirname, 'src/content-scripts/gemini-content.ts'),
          'content-doubao': resolve(import.meta.dirname, 'src/content-scripts/doubao-content.ts'),
          'content-deepseek': resolve(import.meta.dirname, 'src/content-scripts/deepseek-content.ts'),
          'content-claude': resolve(import.meta.dirname, 'src/content-scripts/claude-content.ts'),
        },
      },
    },
    test: {
      globals: true,
      environment: 'jsdom',
      reporters: Boolean(process.stdout.isTTY) && process.env.TERM !== 'dumb' && !process.env.CI
        ? ['default']
        : ['basic'],
      exclude: ['tests/e2e/**', 'node_modules/**'],
    },
  }
})
