/**
 * Next.js 15 의 register() 는 서버 인스턴스당 1회 호출된다.
 * 다만 dev 에서는 런타임별로 각각 호출되고 HMR 재시작 때 다시 호출되므로
 * 실제 부팅 로직은 자체 멱등 가드를 가진 instrumentation-node 에 둔다.
 * side-effect import 는 top-level 이 아니라 반드시 register() 안에서 한다.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./instrumentation-node')
  }
}
