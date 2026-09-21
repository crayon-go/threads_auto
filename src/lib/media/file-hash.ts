import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

/** Stream videos as well as images; never buffer an entire source file. */
export async function fileDigest(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}
