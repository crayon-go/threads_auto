import { normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const blocked = fileURLToPath(new URL('./tests/blocked.ts', import.meta.url))
const forbiddenModules = new Set(
  ['./src/lib/db/index.ts', './src/instrumentation.ts', './src/instrumentation-node.ts', './src/lib/scheduler/index.ts']
    .map((path) => fileURLToPath(new URL(path, import.meta.url))),
)

function rejectProductionModule(id: string) {
  const path = normalize(id.replace(/^\/@fs\//, '/').split(/[?#]/)[0])
  if (forbiddenModules.has(path)) {
    throw new Error(`Forbidden test module before load: ${path}`)
  }
}

export default defineConfig({
  // Vite must not read .env or .env.local, including when credentials exist locally.
  envDir: false,
  esbuild: { jsx: 'automatic' },
  plugins: [{
    name: 'reject-production-db-and-boot',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      if (resolved) rejectProductionModule(resolved.id)
      return resolved
    },
    load(id) {
      rejectProductionModule(id)
      return null
    },
  }],
  resolve: {
    alias: [
      // Distinct query IDs keep mocks separate; a missing factory fails closed.
      { find: /^@\/lib\/(db(?:\/.*)?|env|clients\/.*|media\/.*)$/, replacement: `${blocked}?$1` },
      { find: /^@\/lib\/services\/(media-manager|media-screener|variation-queue|content-generator|metrics-collector|reply-monitor|token-manager)$/, replacement: `${blocked}?services/$1` },
      { find: /^@\/lib\/scheduler(?:\/index)?$/, replacement: `${blocked}?scheduler` },
      { find: /^(node-cron|next\/cache)$/, replacement: `${blocked}?$1` },
      // 쿠팡 브라우저 — 테스트가 실제 크롬을 띄우거나 쿠팡에 접속하지 못하게 막는다
      { find: /^(playwright|playwright-core)$/, replacement: `${blocked}?$1` },
      { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.{ts,tsx}'],
    setupFiles: ['./tests/setup.ts'],
    fileParallelism: false,
  },
})
