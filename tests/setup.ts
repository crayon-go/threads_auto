import Database from 'better-sqlite3'
import fs, { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { URL as NodeURL } from 'node:url'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import type { ContainerStatus, CreateContainerInput, OwnThread } from '@/lib/clients/threads'

const boundary = vi.hoisted(() => {
  const violations: string[] = []
  return {
    violations,
    deny: (operation: string): never => {
      violations.push(operation)
      throw new Error(`Forbidden test operation: ${operation}`)
    },
  }
})

const sqlite = vi.hoisted(() => ({
  nativeOpen: vi.fn<(filename: string, options?: Database.Options) => Database.Database>(),
}))

vi.mock('better-sqlite3', async (importOriginal) => {
  const { default: NativeDatabase } = await importOriginal<{ default: typeof Database }>()
  sqlite.nativeOpen.mockImplementation((filename, options) => new NativeDatabase(filename, options))
  return {
    // Supports both Database(...) and new Database(...); reject before native IO.
    default: function MemoryOnlyDatabase(filename: string, options?: Database.Options) {
      if (filename !== ':memory:') boundary.deny('SQLite filename must be :memory:')
      return sqlite.nativeOpen(filename, options)
    },
  }
})

// Only a verified SQLite denial may be consumed by the deliberate negative test.
export function expectBlockedDatabaseOpen(open: () => unknown) {
  const start = boundary.violations.length
  const nativeCalls = sqlite.nativeOpen.mock.calls.length
  // A broken guard must fail the control, not create its synthetic file.
  sqlite.nativeOpen.withImplementation(() => {
    throw new Error('Unexpected native SQLite delegation in negative control')
  }, () => {
    expect(open).toThrow('Forbidden test operation: SQLite filename must be :memory:')
    expect(boundary.violations.slice(start)).toEqual(['SQLite filename must be :memory:'])
    expect(sqlite.nativeOpen).toHaveBeenCalledTimes(nativeCalls)
    boundary.violations.splice(start, 1)
  })
}

const api = vi.hoisted(() => {
  class ThreadsApiError extends Error {
    constructor(message: string, readonly status = 429) {
      super(message)
    }
    get isRateLimited() { return this.status === 429 }
    readonly isAccessBlocked = false
  }
  class ReplyTargetDeniedError extends ThreadsApiError {}
  const containers = new Map<string, CreateContainerInput>()
  const published: { containerId: string; text: string | undefined }[] = []
  const state = { failures: 0, rejectStatus: 429 }
  return {
    containers, published, state, ThreadsApiError, ReplyTargetDeniedError,
    getPublishingLimit: vi.fn(async () => ({ quotaUsage: 0, quotaTotal: 250, replyUsage: 0, replyTotal: 1000 })),
    createContainer: vi.fn(async (input: CreateContainerInput) => {
      const id = `container-${containers.size + 1}`
      // Simulate API creation-time content, not a live reference to the DB row.
      containers.set(id, Object.freeze(structuredClone(input)))
      return id
    }),
    getContainerStatus: vi.fn(async (id: string): Promise<ContainerStatus> => {
      if (!containers.has(id)) throw new Error(`Unknown container: ${id}`)
      return { status: 'FINISHED' as const }
    }),
    publishContainer: vi.fn(async (id: string) => {
      const snapshot = containers.get(id)
      if (!snapshot) throw new Error(`Unknown container: ${id}`)
      if (state.failures > 0) {
        state.failures--
        throw new ThreadsApiError('Synthetic publish rejection', state.rejectStatus)
      }
      published.push({ containerId: id, text: snapshot.text })
      return `media-${published.length}`
    }),
    getPost: vi.fn(async (id: string) => ({ permalink: `https://example.invalid/${id}` })),
    listOwnThreads: vi.fn(async (): Promise<{ items: OwnThread[]; complete: boolean }> => ({ items: [], complete: false })),
  }
})

const media = vi.hoisted(() => {
  const queued = new Set<number>()
  return {
    queued,
    markUsed: vi.fn(async () => {}),
    blockedAttachmentReason: vi.fn(() => null),
    isVariationQueued: vi.fn((id: number) => queued.has(id)),
    enqueueVariation: vi.fn((id: number) => {
      queued.add(id)
      return { ok: true }
    }),
  }
})

export { api, media, sqlite }

vi.mock('@/lib/db', () => ({ getDb: () => db }))
vi.mock('@/lib/env', () => ({
  isMockMode: () => false,
  // 두 자동화 스위치 — 기본은 켜짐. 끈 경우를 보는 테스트는 vi.mocked(...).mockReturnValue(false) 로 바꾼다
  isPostAutomationEnabled: vi.fn(() => true),
  isReplyAutomationEnabled: vi.fn(() => true),
  isSchedulerEnabled: vi.fn(() => true),
}))
vi.mock('@/lib/clients/threads', () => api)
vi.mock('@/lib/clients/azure-image', () => ({ isAzureImageConfigured: () => boundary.deny('Azure AI') }))
vi.mock('@/lib/clients/claude', () => ({ isClaudeConfigured: () => boundary.deny('Claude AI') }))
vi.mock('@/lib/clients/media-host', () => ({ hostMediaRows: () => boundary.deny('media hosting') }))
vi.mock('@/lib/services/media-manager', () => ({
  markUsed: media.markUsed,
  releaseAssets: () => boundary.deny('release media'),
  scanInbox: () => boundary.deny('scan media'),
}))
vi.mock('@/lib/services/media-screener', () => ({
  blockedAttachmentReason: media.blockedAttachmentReason,
  countPendingScreen: () => boundary.deny('count screening'),
  screenPending: () => boundary.deny('screen media'),
  screenDaily: () => boundary.deny('screen media'),
}))
vi.mock('@/lib/services/variation-queue', () => ({
  enqueueVariation: media.enqueueVariation,
  isVariationQueued: media.isVariationQueued,
  enqueueNextAutoVariation: () => boundary.deny('automatic variation'),
}))
vi.mock('@/lib/services/content-generator', () => ({ generateNewPost: () => boundary.deny('generate content') }))
// 사진 폴더 정리는 실제 파일을 옮긴다 — media-folders.test.ts 만 임시 폴더에서 진짜로 돌린다
vi.mock('@/lib/services/media-folders', () => ({ organizeAsset: async () => 'nothing', organizeMediaFolders: async () => ({ moved: 0, skipped: 0 }) }))
vi.mock('@/lib/services/metrics-collector', () => ({ collectMetrics: () => boundary.deny('collect metrics') }))
vi.mock('@/lib/services/reply-monitor', () => ({
  draftPendingReplies: () => boundary.deny('draft replies'),
  fetchNewReplies: () => boundary.deny('fetch replies'),
}))
vi.mock('@/lib/services/token-manager', () => ({ refreshTokenNow: () => boundary.deny('refresh token') }))
vi.mock('@/lib/scheduler', () => ({ isSchedulerRunning: () => false }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('node:fs/promises', () => ({
  default: new Proxy({}, { get: (_, name) => () => boundary.deny(`media filesystem: ${String(name)}`) }),
}))

vi.stubGlobal('fetch', () => boundary.deny('fetch'))
for (const client of [http, https]) {
  vi.spyOn(client, 'request').mockImplementation(() => boundary.deny('HTTP request'))
  vi.spyOn(client, 'get').mockImplementation(() => boundary.deny('HTTP get'))
}

// Only this checked-in schema is read; the production DB initializer is never loaded.
// Use Node's constructor so Vite does not rewrite this as a browser asset URL in jsdom.
const schema = readFileSync(new NodeURL('../src/lib/db/schema.sql', import.meta.url), 'utf8')
export let db: Database.Database

// 쿠팡 로그인 상태는 실제 data/coupang 이 아니라 빈 임시 폴더에서 읽는다 — 저장된 실제 로그인 정보로 크롬을 열지 않게
process.env.COUPANG_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-test-coupang-'))

beforeEach(() => {
  vi.clearAllMocks()
  boundary.violations.length = 0
  api.containers.clear()
  api.published.length = 0
  api.state.failures = 0
  api.state.rejectStatus = 429
  media.queued.clear()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-15T12:00:00.000Z'))
  db = new Database(':memory:')
  db.exec(schema)
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('threads_access_token', JSON.stringify('synthetic-test-token'))
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('min_gap_minutes', '0')
})

afterEach(() => {
  db.close()
  vi.clearAllTimers()
  vi.useRealTimers()
  // Fail even if production code caught a forbidden operation's exception.
  expect(boundary.violations).toEqual([])
})
