/** Process-local, disposable thumbnails. Original bytes must be verified before consulting this cache. */
const MAX_BYTES = 32 * 1024 * 1024
const MAX_ENTRIES = 256
const MAX_PENDING = 32
const entries = new Map<string, Buffer>()
const pending = new Map<string, Promise<Buffer>>()
let totalBytes = 0

export async function cachedThumbnail(
  sourceDigest: string,
  width: number,
  render: () => Promise<Buffer>,
): Promise<Buffer> {
  const key = `${sourceDigest}:${width}`
  const cached = entries.get(key)
  if (cached) {
    entries.delete(key)
    entries.set(key, cached)
    return cached
  }
  const running = pending.get(key)
  if (running) return running
  // Bound bookkeeping even for requests with many arbitrary widths.
  if (pending.size >= MAX_PENDING) return render()
  const work = Promise.resolve().then(render).then((bytes) => {
    if (bytes.length <= MAX_BYTES) {
      while (entries.size >= MAX_ENTRIES || totalBytes + bytes.length > MAX_BYTES) {
        const oldest = entries.keys().next().value!
        totalBytes -= entries.get(oldest)!.length
        entries.delete(oldest)
      }
      entries.set(key, bytes)
      totalBytes += bytes.length
    }
    return bytes
  }).finally(() => pending.delete(key))
  pending.set(key, work)
  return work
}
