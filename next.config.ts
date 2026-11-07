import type { NextConfig } from 'next'
import { SERVER_ACTION_BODY_SIZE } from './src/lib/media/upload-rules'

const nextConfig: NextConfig = {
  // better-sqlite3 / sharp는 네이티브 바이너리라 번들링하면 안 된다.
  // (better-sqlite3는 Next 기본 external 목록에도 있지만 의도를 명시해 둔다)
  // playwright 는 쿠팡파트너스 화면을 여는 데 쓴다 — 브라우저를 띄우는 패키지라 번들에 넣지 않는다.
  serverExternalPackages: ['better-sqlite3', 'sharp', 'playwright', 'playwright-core'],
  // Keep visited dashboard routes warm during local use rather than disposing after one minute.
  onDemandEntries: { maxInactiveAge: 30 * 60 * 1000, pagesBufferLength: 12 },

  experimental: {
    serverActions: { bodySizeLimit: SERVER_ACTION_BODY_SIZE },
  },

  images: {
    // 미디어 미리보기는 /api/media/serve?p=...&e=...&s=... 형태의 서명 URL 이다.
    // Next 16 부터 쿼리스트링이 붙은 로컬 이미지는 이 목록에 없으면 차단된다
    // (15 에서는 경고만 나온다). 미리 등록해 두지 않으면 업그레이드 순간
    // 미디어 화면의 썸네일이 전부 깨진다.
    //
    // `search` 를 일부러 생략한다: 서명·만료가 매번 달라 고정값을 쓸 수 없고,
    // 문서 예시의 `search: ''` 는 "쿼리스트링이 없어야 통과" 라는 뜻이라 정반대로 막힌다.
    localPatterns: [{ pathname: '/api/media/serve' }],
  },
}

export default nextConfig
