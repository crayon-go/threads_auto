/**
 * 서울 날씨 — 쿠팡 검색어를 고를 때 "내일 비 온다", "갑자기 영하" 같은 지금의 필요를 잡는다.
 * Open-Meteo (키 없는 공개 예보 API). 받지 못하면 날씨 없이 고른다 — 상품 고르기를 막지 않는다. 한 시간 동안 다시 쓴다.
 */
const URL_SEOUL = 'https://api.open-meteo.com/v1/forecast?latitude=37.5665&longitude=126.978' +
  '&current=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
  '&timezone=Asia%2FSeoul&forecast_days=2'

/** WMO 날씨 코드 → 한국어 */
function describeCode(code: number): string {
  if (code === 0) return '맑음'
  if (code <= 2) return '구름 조금'
  if (code === 3) return '흐림'
  if (code === 45 || code === 48) return '안개'
  if (code >= 51 && code <= 57) return '이슬비'
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return '비'
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return '눈'
  if (code >= 95) return '뇌우'
  return '알 수 없음'
}

type Forecast = {
  current?: { temperature_2m?: number; weather_code?: number }
  daily?: { weather_code?: number[]; temperature_2m_max?: number[]; temperature_2m_min?: number[]; precipitation_probability_max?: number[] }
}

export function describeForecast(f: Forecast): string | null {
  const d = f.daily
  if (!d?.temperature_2m_max?.length || !d.temperature_2m_min?.length) return null
  const day = (i: number, label: string) => {
    if (d.temperature_2m_max?.[i] === undefined || d.temperature_2m_min?.[i] === undefined) return null
    const rain = d.precipitation_probability_max?.[i]
    return `${label} ${describeCode(d.weather_code?.[i] ?? -1)}, ${Math.round(d.temperature_2m_min[i])}~${Math.round(d.temperature_2m_max[i])}도` +
      (rain !== undefined ? `, 비 올 확률 ${rain}%` : '')
  }
  const now = f.current?.temperature_2m !== undefined ? `지금 ${Math.round(f.current.temperature_2m)}도 ${describeCode(f.current.weather_code ?? -1)}` : null
  return ['서울', now, day(0, '오늘'), day(1, '내일')].filter(Boolean).join(' · ')
}

let cached: { at: number; text: string | null } | null = null

export async function seoulWeather(): Promise<string | null> {
  if (cached && Date.now() - cached.at < 60 * 60_000) return cached.text
  try {
    const res = await fetch(URL_SEOUL, { signal: AbortSignal.timeout(5_000) })
    const text = res.ok ? describeForecast(await res.json() as Forecast) : null
    cached = { at: Date.now(), text }
    return text
  } catch {
    cached = { at: Date.now(), text: null }
    return null
  }
}
