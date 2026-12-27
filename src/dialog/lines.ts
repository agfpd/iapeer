import { readSync } from 'node:fs'

// Buffer a line only up to the parser limit. A very large image/tool
// record still advances to its LF; never resume in the middle of JSON.
export function* lines(fd:number, offset:number, end:number) {
  let chunks: Buffer[] = [], size = 0
  while (offset < end) {
    const chunk = Buffer.allocUnsafe(Math.min(128 * 1024, end - offset))
    if (readSync(fd,chunk,0,chunk.length,offset) !== chunk.length) throw Error('short read')
    offset += chunk.length
    let start = 0
    while (start < chunk.length) {
      const lf = chunk.indexOf(10,start)
      const part = chunk.subarray(start,lf < 0 ? chunk.length : lf)
      size += part.length
      const over = size > 32 * 1024 ** 2
      if (over) chunks.length = 0
      else chunks.push(part)
      if (lf < 0) break
      yield {length:size+1,line:over ? undefined : chunks.length === 1 ? part : Buffer.concat(chunks,size)}
      chunks = []
      size = 0
      start = lf + 1
    }
  }
}
