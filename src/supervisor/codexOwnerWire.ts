// Private UDS only. Pass the original HTTP upgrade and WS frames through verbatim,
// except for responses to our own RPCs. One ordered connection is important: a
// selection change and admission cannot race on two unrelated RPC connections.
import { randomBytes } from 'node:crypto'
import { dlopen, ptr } from 'bun:ffi'

// SOL_LOCAL, LOCAL_PEERPID (macOS). Check both ends before forwarding ANY data.
// No cwd/process-name fallback; Bun's public Socket type lacks fd on older versions.
const peerApi = () => dlopen('/usr/lib/libSystem.B.dylib', {
  getsockopt: { args: ['i32', 'i32', 'i32', 'ptr', 'ptr'], returns: 'i32' },
})
let api: ReturnType<typeof peerApi> | undefined
export function hasPeer(sock: object, expected: number): boolean {
  const fd = (sock as {fd?: number}).fd
  if (process.platform !== 'darwin' || fd === undefined || fd < 0 || !(expected > 1)) return false
  const pid = new Int32Array(1), len = new Uint32Array([4])
  api ??= peerApi()
  return api.symbols.getsockopt(fd, 0, 2, ptr(pid), ptr(len)) === 0 && len[0] === 4 && pid[0] === expected
}

export const MAX_WIRE = 32 << 20

function mask(data: Buffer, key: Buffer) {
  for (let i = 0; i < data.length; ++i) data[i] ^= key[i & 3]!
}

/** RFC6455 client-side text frame. */
export function clientFrame(message: object): Buffer {
  const body = Buffer.from(JSON.stringify(message)), n = body.length
  if (n > MAX_WIRE) throw Error('oversize Codex RPC')
  const head = Buffer.alloc(n < 126 ? 2 : n <= 65535 ? 4 : 10)
  head[0] = 0x81
  head[1] = 128 | (n < 126 ? n : n <= 65535 ? 126 : 127)
  if (head.length === 4) head.writeUInt16BE(n, 2)
  if (head.length === 10) head.writeBigUInt64BE(BigInt(n), 2)
  const key = randomBytes(4)
  mask(body, key)
  return Buffer.concat([head, key, body])
}

export type RpcMessage = Record<string, any>
export class CodexWireClose extends Error {}

/** Passive decoder for Codex's uncompressed text protocol. Observe a complete
 * JSON message before forwarding; control frames still flow during fragments.
 * Unsupported extensions, binary data or a broken stream invalidate the pair. */
export class CodexWire {
  private upgraded = false
  private pending: Buffer = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private parts: Buffer[] = []
  private size = 0
  constructor(private client: boolean, private send: (wire: Buffer) => void,
              private observe: (message: RpcMessage) => boolean) {}

  get ready() { return this.upgraded && !this.pending.length && !this.fragments.length }

  receive(bytes: Buffer) {
    this.pending = this.pending.length ? Buffer.concat([this.pending, bytes]) : Buffer.from(bytes)
    if (!this.upgraded) {
      const end = this.pending.indexOf('\r\n\r\n')
      if (end > 16384 || (end < 0 && this.pending.length > 16384)) throw Error('oversize WS handshake')
      if (end < 0) return
      const header = this.pending.subarray(0, end + 4)
      const text = header.toString('latin1')
      if (!(this.client ? /^GET \S+ HTTP\/1\.1\r\n/ : /^HTTP\/1\.1 101\b/).test(text) ||
          !/^upgrade:\s*websocket\s*$/im.test(text) || (!this.client && /^sec-websocket-extensions:/im.test(text)))
        throw Error('unexpected Codex WS handshake')
      this.pending = this.pending.subarray(end + 4)
      this.upgraded = true
      this.send(header)
    }
    while (this.pending.length >= 2) {
      const buf = this.pending
      const opcode = buf[0]! & 15, fin = !!(buf[0]! & 128)
      if (buf[0]! & 0x70 || !!(buf[1]! & 128) !== this.client) throw Error('bad WS flags')
      const code = buf[1]! & 127
      const prefix = code === 127 ? 10 : code === 126 ? 4 : 2
      if (buf.length < prefix) return
      const n = code === 127 ? Number(buf.readBigUInt64BE(2)) : code === 126 ? buf.readUInt16BE(2) : code
      if (n > MAX_WIRE || this.size + n > MAX_WIRE) throw Error('oversize WS payload')
      const start = prefix + (this.client ? 4 : 0)
      if (buf.length < start + n) return
      const frame = buf.subarray(0, start + n)
      this.pending = buf.subarray(start + n)
      if (opcode === 8 && fin && n <= 125 && n !== 1) throw new CodexWireClose('Codex connection closed')
      if ((opcode === 9 || opcode === 10) && fin && n <= 125) {
        this.send(frame)
        continue
      }
      if (opcode !== (this.fragments.length ? 0 : 1) || this.fragments.length >= 4096)
        throw Error('unexpected WS opcode or fragmentation')
      const body = Buffer.from(frame.subarray(start))
      if (this.client) mask(body, frame.subarray(prefix, start))
      this.parts.push(body)
      this.fragments.push(frame)
      this.size += n
      if (!fin) continue
      const msg = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(this.parts)))
      if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) throw Error('bad Codex RPC')
      if (this.observe(msg)) for (const raw of this.fragments) this.send(raw)
      this.parts = []
      this.fragments = []
      this.size = 0
    }
  }
}
