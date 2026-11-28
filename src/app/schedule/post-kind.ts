/**
 * 스케줄링 관리의 글 종류 이름 — 목록(live-status)과 타임라인(live-hero)이 같이 쓴다.
 * 일반글은 사진이 붙었는지까지 보인다 (2026-11-24 사용자: "일반을 일반(글), 일반(사진) 처럼 나눠서").
 * 2026-11-28 부터 계획 때 사진 자리를 정해 두므로 쓰기 전에도 보인다. 계획 전에 만든 예전 자리만 '일반(미정)' 이다.
 * 사진 자리라도 쓸 때 쓸 사진이 없으면 글만 올라간다.
 */
export type PostMedia = 'text' | 'image' | 'video' | null

export type KindFlags = { coupang: boolean; series: boolean; cabin?: boolean; media?: PostMedia }

export const NORMAL_MEDIA_LABEL: Record<Exclude<PostMedia, null> | 'undecided', string> = {
  text: '일반(글)',
  image: '일반(사진)',
  video: '일반(영상)',
  undecided: '일반(미정)',
}

export function normalLabel(media: PostMedia | undefined): string {
  return NORMAL_MEDIA_LABEL[media ?? 'undecided']
}

/** 글 종류 전체 이름 — 제목·안내 문구용 */
export function postKindName(p: KindFlags): string {
  return p.coupang ? '쿠팡글' : p.series ? '스하리 프로젝트' : p.cabin ? '기내 TMI' : normalLabel(p.media)
}

/** 사진·영상이 붙은 일반글 색 — 일반(글)의 연한 회색과 같은 계열로 짙게. 보라는 답글 점(#a21caf)과 헷갈렸다 */
export const PHOTO_COLOR = '#334155'
