/**
 * 압축 없는(store) ZIP 을 직접 만든다.
 *
 * 왜 직접 만드나: 여러 장을 브라우저로 내려받으려면 파일 하나로 묶는 게 확실하다.
 * (`<a download>` 를 여러 번 클릭하는 방식은 브라우저가 두 번째부터 차단한다.)
 * 그런데 PNG 는 이미 압축돼 있어 deflate 를 다시 걸어도 거의 줄지 않는다 —
 * 즉 압축 라이브러리를 새로 넣어 얻을 게 없다. 그래서 method 0(저장)만 구현한다.
 *
 * 형식 근거: PKWARE APPNOTE. 로컬 헤더 → 데이터 → 중앙 디렉토리 → EOCD 순서이고,
 * 한글 파일명이 깨지지 않게 general purpose flag 의 bit 11(UTF-8)을 세운다.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** MS-DOS 형식 시각. 초는 2초 단위, 연도는 1980 기준이다. */
function dosDateTime(d: Date): { time: number; date: number } {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

export type ZipEntry = { name: string; data: Buffer }

/** 엔트리들을 ZIP 한 덩어리로 만든다. 메모리에 다 올리므로 수십 MB 규모까지만 쓴다. */
export function createZip(entries: ZipEntry[], now: Date = new Date()): Buffer {
  const { time, date } = dosDateTime(now)
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  // 같은 이름이 두 번 들어가면 압축 파일을 여는 쪽에서 하나가 덮인다 → -2 를 붙인다
  const seen = new Set<string>()

  for (const entry of entries) {
    let name = entry.name
    if (seen.has(name)) {
      const dot = name.lastIndexOf('.')
      const base = dot > 0 ? name.slice(0, dot) : name
      const ext = dot > 0 ? name.slice(dot) : ''
      let i = 2
      while (seen.has(`${base}-${i}${ext}`)) i++
      name = `${base}-${i}${ext}`
    }
    seen.add(name)

    const nameBuf = Buffer.from(name, 'utf8')
    const crc = crc32(entry.data)
    const size = entry.data.length

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // bit 11: 파일명이 UTF-8
    local.writeUInt16LE(0, 8) // method 0 = store
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(size, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28) // extra field 없음
    locals.push(local, nameBuf, entry.data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(size, 20)
    central.writeUInt32LE(size, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30) // extra
    central.writeUInt16LE(0, 32) // comment
    central.writeUInt16LE(0, 34) // disk number
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE(0, 38) // external attrs
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)

    offset += local.length + nameBuf.length + size
  }

  const centralSize = centrals.reduce((n, b) => n + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4) // this disk
  eocd.writeUInt16LE(0, 6) // disk with central dir
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20) // comment length

  return Buffer.concat([...locals, ...centrals, eocd])
}
