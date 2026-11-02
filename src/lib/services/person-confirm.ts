/**
 * 인물 사진은 사람이 확인한 변형본만 쓴다 (2026-11-02 사용자 결정 — 변형을 거쳐도 반드시 직접 컨펌).
 * 다른 변형본으로 바꾸면 확인이 풀린다. 인물 없는 사진·영상은 확인 없이 자동으로 쓴다.
 * `prefix` 는 테이블 별칭 ('a.' 등).
 */
export const personConfirmedSql = (prefix = '') =>
  `(${prefix}kind<>'image' OR ${prefix}subject IS NOT 'person' OR ` +
  `(${prefix}confirmed_variant_id IS NOT NULL AND ${prefix}confirmed_variant_id=${prefix}active_variant_id))`
