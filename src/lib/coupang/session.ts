/**
 * 쿠팡파트너스 로그인 세션 — naver_blog 의 coupang-session.ts 를 옮겨 왔다 (2026-11-07).
 *
 * 쿠팡 전용 크롬 프로필(data/coupang/profile)을 계속 쓴다. 열 때 파트너스가 login.coupang.com 으로 보내면
 * 저장된 아이디·비밀번호로 자동 로그인한다. 캡차·추가 인증이 뜨면 풀지 않고 실패로 돌려준다 —
 * 그때는 쿠팡 메뉴의 '직접 로그인'(창을 띄워 사람이 마무리)으로 푼다.
 *
 * 로그인 화면 (naver_blog 실측 2026-11-05): #login-email-input, #login-password-input, #login-keep-state,
 * button._loginSubmitButton, 캡차 #login-captcha-input.
 * 창 (2026-11-11 바꿈): 평소에는 창 없이 연다. 로그인된 전용 프로필을 이어 쓰면 막히지 않았다 (실측). 막히면 한 번만
 * 화면 밖 창으로 다시 연다 — naver_blog 실측(2026-11-05)에서 매번 새 컨텍스트·창 없이 열면 /api/v1/config 가 쿠팡
 * 봇 차단(Akamai) 403 을 받아 빈 화면이 됐다. 탐지를 속이는 조작은 하지 않는다 — 약관·계정 정지 위험.
 */
import fs from 'node:fs'
import type { BrowserContext, Page } from 'playwright'
import { logWarn } from '@/lib/activity-log'
import { getCoupangCredentials } from './credentials'
import { coupangStatePath } from './paths'

const PROFILE_DIR = 'profile'
const BACKOFF_FILE = 'login-backoff.json'
/** 연속 실패 뒤 다음 자동 로그인까지 기다리는 분. 3번 연속 실패면 사람이 풀 때까지 멈춘다. */
const BACKOFF_MIN = [10, 30]
const MAX_FAILURES = 3
const VIEWPORT = { width: 1440, height: 1100 }

export const LINK_PAGE = 'https://partners.coupang.com/#affiliate/ws/link'

export type CoupangLoginCode = 'ok' | 'no-credentials' | 'captcha' | 'bad-credentials' | 'backoff' | 'blocked' | 'error'

export class CoupangLoginError extends Error {
  constructor(readonly code: CoupangLoginCode, message: string) {
    super(message)
  }
}

export type CoupangSession = { context: BrowserContext; page: Page; close(): Promise<void> }

type BackoffState = { failures: number; lastFailAt: number; reason?: string }

function readBackoff(): BackoffState | null {
  try {
    return JSON.parse(fs.readFileSync(coupangStatePath(BACKOFF_FILE), 'utf8')) as BackoffState
  } catch {
    return null
  }
}

export function clearCoupangLoginBackoff(): void {
  fs.rmSync(coupangStatePath(BACKOFF_FILE), { force: true })
}

/** 자동 로그인을 지금 시도하면 안 되는 이유 (없으면 null). */
export function coupangLoginBlockReason(nowMs = Date.now()): string | null {
  const state = readBackoff()
  if (!state || state.failures <= 0) return null
  if (state.failures >= MAX_FAILURES) {
    return `쿠팡 자동 로그인이 ${state.failures}번 연속 실패해 멈췄습니다 (${state.reason ?? '실패'}). 로그인 정보를 다시 저장하거나 '직접 로그인'으로 풀어 주세요.`
  }
  const waitMs = BACKOFF_MIN[Math.min(state.failures, BACKOFF_MIN.length) - 1] * 60_000 - (nowMs - state.lastFailAt)
  return waitMs > 0 ? `최근 쿠팡 로그인 실패 (${state.reason ?? '실패'})로 ${Math.ceil(waitMs / 60_000)}분 뒤에 다시 시도합니다.` : null
}

function recordFailure(reason: string): void {
  const prev = readBackoff()
  const state: BackoffState = { failures: (prev?.failures ?? 0) + 1, lastFailAt: Date.now(), reason }
  fs.writeFileSync(coupangStatePath(BACKOFF_FILE), JSON.stringify(state), { mode: 0o600 })
}

export function coupangSessionSaved(): boolean {
  return fs.existsSync(coupangStatePath(PROFILE_DIR))
}

const isLoginUrl = (url: string) => /login\.coupang\.com/.test(url)

/** 파트너스 화면은 /api/v1/config 를 받아야 그려진다. 403 이면 빈 화면 — 그것을 '로그인됨' 으로 보면 안 된다. */
function watchConfig(page: Page): () => number | null {
  let status: number | null = null
  page.on('response', (res) => {
    if (/partners\.coupang\.com\/api\/v1\/config(\?|$)/.test(res.url())) status = res.status()
  })
  return () => status
}

async function assertPartnersReady(page: Page, configStatus: () => number | null, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    const rendered = (await page.evaluate(() => document.body?.innerText.trim() ?? '').catch(() => '')).length > 0
    if (configStatus() === 200 && rendered) return
    await page.waitForTimeout(1_000)
  }
  if (isLoginUrl(page.url())) throw new CoupangLoginError('error', '쿠팡 로그인 뒤에도 로그인 화면에 머물러 있습니다.')
  throw new CoupangLoginError('blocked', `쿠팡파트너스 화면이 쿠팡 봇 차단에 막혔습니다 (config ${configStatus() ?? '응답 없음'}). '직접 로그인' 창에서 화면이 뜨는지 확인해 주세요.`)
}

/** 파트너스 첫 화면은 prelogin 을 부른 뒤에야 로그인 화면으로 보낸다 (실측 6~10초). */
async function landedOnLogin(page: Page): Promise<boolean> {
  try {
    await page.waitForURL((url) => isLoginUrl(url.toString()), { timeout: 15_000 })
    return true
  } catch {
    return isLoginUrl(page.url())
  }
}

async function typeSlowly(page: Page, selector: string, text: string): Promise<void> {
  await page.click(selector)
  await page.fill(selector, '')
  for (const ch of text) {
    await page.keyboard.type(ch)
    await page.waitForTimeout(70 + Math.floor(Math.random() * 110))
  }
}

const captchaVisible = (page: Page) => page.locator('#login-captcha-input').first().isVisible().catch(() => false)

/** 저장된 정보로 로그인한다. manualWaitMs 가 있으면 (직접 로그인 창) 사람이 캡차·추가 인증을 마칠 때까지 기다린다. */
async function loginOnPage(page: Page, manualWaitMs = 0): Promise<void> {
  const creds = getCoupangCredentials()
  if (!creds && !manualWaitMs) throw new CoupangLoginError('no-credentials', '쿠팡 로그인 정보가 없습니다. 쿠팡 파트너스 메뉴에서 아이디·비밀번호를 저장하세요.')
  await page.waitForSelector('#login-email-input', { timeout: 20_000 })
  if (creds) {
    await typeSlowly(page, '#login-email-input', creds.id)
    await page.waitForTimeout(400)
    await typeSlowly(page, '#login-password-input', creds.password)
    const keep = page.locator('#login-keep-state')
    if (!(await keep.isChecked().catch(() => true))) {
      await page.locator("label[for='login-keep-state']").click({ timeout: 3_000 }).catch(() => keep.check({ force: true }).catch(() => {}))
    }
    await page.waitForTimeout(500)
    if (!manualWaitMs || !(await captchaVisible(page))) {
      await page.locator('button._loginSubmitButton').first().click({ timeout: 5_000 })
    }
  }
  try {
    await page.waitForURL((url) => /partners\.coupang\.com/.test(url.toString()), { timeout: manualWaitMs || 30_000 })
    return
  } catch {
    // 아래에서 원인을 가린다
  }
  if (await captchaVisible(page)) {
    throw new CoupangLoginError('captcha', "쿠팡 로그인에 자동입력 방지문자(캡차)가 떴습니다. 쿠팡 파트너스 메뉴의 '직접 로그인'으로 한 번 로그인해 주세요.")
  }
  const messages = await page.locator(".member__message-area--error, .login__error, [class*='error']").allInnerTexts().catch(() => [] as string[])
  const text = messages.map((t) => t.trim()).filter(Boolean).join(' ').slice(0, 120)
  if (/비밀번호|아이디|일치/.test(text)) throw new CoupangLoginError('bad-credentials', `쿠팡 로그인 실패: ${text}`)
  throw new CoupangLoginError('error', `쿠팡 로그인 뒤 파트너스로 돌아오지 않았습니다${text ? ` (${text})` : ''}.`)
}

/**
 * 로그인된 파트너스 링크 생성 화면을 연다. 로그아웃 상태면 자동 로그인 1회 (실패 대기 중이면 바로 실패).
 * manualWaitMs 는 '직접 로그인' 전용 — 창을 화면에 띄우고 사람이 마무리할 때까지 기다린다.
 */
export async function openCoupangPartners(opts: { manualWaitMs?: number } = {}): Promise<CoupangSession> {
  // '직접 로그인' 은 사람이 창을 봐야 한다. 그 밖에는 창 없이 연다 — 막히면 한 번만 화면 밖 창으로 다시 연다
  if (opts.manualWaitMs) return openWith('window', opts.manualWaitMs)
  try {
    return await openWith('headless')
  } catch (error) {
    if (!(error instanceof CoupangLoginError) || error.code !== 'blocked') throw error
    logWarn('coupang', '창 없이 연 쿠팡파트너스가 막혀 화면 밖 창으로 다시 엽니다')
    return openWith('offscreen')
  }
}

/** 설치된 Chrome 의 실제 버전 — 창 없이 열 때 UA 의 'HeadlessChrome' 을 일반 Chrome 으로 바꾸는 데 쓴다 */
let chromeMajor: string | null = null
async function chromeUserAgent(): Promise<string> {
  if (!chromeMajor) {
    try {
      const { execFile } = await import('node:child_process')
      const out = await new Promise<string>((resolve, reject) =>
        execFile('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--version'], { timeout: 5_000 }, (e, stdout) => e ? reject(e) : resolve(stdout)))
      chromeMajor = out.match(/(\d+)\.\d+\.\d+/)?.[1] ?? null
    } catch {
      chromeMajor = null
    }
  }
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor ?? '157'}.0.0.0 Safari/537.36`
}

/**
 * @param mode headless: 창 없이 (2026-11-11 실측 — 로그인된 전용 프로필을 이어 쓰면 config·검색·베스트 목록 모두 200.
 *   naver_blog 가 막혔던 것은 매번 새 컨텍스트로 열었을 때다) / offscreen: 화면 밖 창 / window: 보이는 창 (직접 로그인)
 */
async function openWith(mode: 'headless' | 'offscreen' | 'window', manualWaitMs?: number): Promise<CoupangSession> {
  const manual = mode === 'window'
  const { chromium } = await import('playwright')
  const context = await chromium.launchPersistentContext(coupangStatePath(PROFILE_DIR), {
    headless: mode === 'headless',
    // 설치된 Google Chrome — 번들 Chromium 은 자동화 신호를 헤더에 싣는다 (naver_blog browser-ua.ts)
    channel: 'chrome',
    args: ['--disable-blink-features=AutomationControlled', ...(mode === 'offscreen' ? ['--window-position=-2400,-2400'] : [])],
    // 창 없이 열면 UA 에 HeadlessChrome 이 찍힌다 — 일반 Chrome 과 같게 맞춘다
    ...(mode === 'headless' ? { userAgent: await chromeUserAgent() } : {}),
    locale: 'ko-KR',
    timezoneId: 'Asia/Seoul',
    viewport: VIEWPORT,
  })
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    let configStatus = watchConfig(page)
    await page.goto(LINK_PAGE, { waitUntil: 'load', timeout: 60_000 })
    if (await landedOnLogin(page)) {
      if (!manual) {
        const blocked = coupangLoginBlockReason()
        if (blocked) throw new CoupangLoginError('backoff', blocked)
      }
      try {
        await loginOnPage(page, manualWaitMs)
      } catch (error) {
        if (error instanceof CoupangLoginError && error.code !== 'no-credentials') recordFailure(error.code)
        throw error
      }
      clearCoupangLoginBackoff()
      await page.waitForTimeout(2_000)
      configStatus = watchConfig(page)
      await page.goto(LINK_PAGE, { waitUntil: 'load', timeout: 60_000 })
    }
    await assertPartnersReady(page, configStatus, manualWaitMs ?? 20_000)
    return { context, page, close: async () => { await context.close().catch(() => {}) } }
  } catch (error) {
    await context.close().catch(() => {})
    throw error
  }
}

/* 쿠팡 브라우저는 한 번에 하나 — 같은 프로필 폴더는 크롬 두 개가 동시에 열 수 없다. */
type Chain = { tail: Promise<void>; busy: number }
const LOCK_KEY = '__threadsCoupangChain__'
function chain(): Chain {
  const g = globalThis as unknown as Record<string, Chain | undefined>
  return (g[LOCK_KEY] ??= { tail: Promise.resolve(), busy: 0 })
}

export function coupangBusy(): boolean {
  return chain().busy > 0
}

/** 쿠팡 브라우저 차례를 받는다. 돌려받은 함수로 반납한다 (여러 번 불러도 한 번만). */
export async function acquireCoupangLock(): Promise<() => void> {
  const c = chain()
  c.busy++
  let release!: () => void
  const mine = new Promise<void>((resolve) => (release = resolve))
  const prev = c.tail
  c.tail = prev.then(() => mine)
  await prev
  let done = false
  return () => {
    if (done) return
    done = true
    c.busy--
    release()
  }
}

/** 쿠팡 메뉴의 '로그인 확인'·'직접 로그인' — 열어서 로그인 상태를 만들고 닫는다. */
export async function checkCoupangLogin(opts: { headed?: boolean } = {}): Promise<{ ok: boolean; code: CoupangLoginCode; message: string }> {
  const release = await acquireCoupangLock()
  try {
    const session = await openCoupangPartners(opts.headed ? { manualWaitMs: 180_000 } : {})
    await session.close()
    return { ok: true, code: 'ok', message: '쿠팡파트너스 로그인을 확인했습니다.' }
  } catch (error) {
    if (error instanceof CoupangLoginError) return { ok: false, code: error.code, message: error.message }
    return { ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
  } finally {
    release()
  }
}
