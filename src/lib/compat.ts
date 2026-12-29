/**
 * iOS 兼容：Tauri 在 iOS 上用 tauri://localhost 加载页面，WKWebView 不把它当“安全上下文”，
 * 于是 crypto.randomUUID、crypto.subtle、navigator.clipboard 这些只给 HTTPS 的接口都不存在。
 * 这里在启动最早期补上（只在缺的时候补，其他平台不受影响）：
 * - crypto.randomUUID：用 getRandomValues（不受安全上下文限制）拼一个 v4 UUID
 * - crypto.subtle.digest：SHA-1（foliate-js 解混淆字体用）与 SHA-256（书籍指纹、OneDrive 登录用）的纯 JS 实现
 */

/**
 * 旧版 WebView 兼容：很多墨水屏阅读器、老平板的 WebView 停在一两年前的版本，缺这些较新的接口。
 * 其中 groupBy（Chrome 117 才有）是解析 EPUB 必需的，没有它一本都导不进来，只会报“文件内部格式有误”。
 */
const lack = (o: object, k: string, fn: unknown) => {
  if (!(k in o)) Object.defineProperty(o, k, { value: fn, writable: true, configurable: true })
}
lack(Map, 'groupBy', (items: Iterable<unknown>, key: (x: unknown, i: number) => unknown) => {
  const out = new Map<unknown, unknown[]>()
  let i = 0
  for (const x of items) {
    const k = key(x, i++)
    const list = out.get(k)
    if (list) list.push(x)
    else out.set(k, [x])
  }
  return out
})
lack(Object, 'groupBy', (items: Iterable<unknown>, key: (x: unknown, i: number) => PropertyKey) => {
  const out: Record<PropertyKey, unknown[]> = Object.create(null)
  let i = 0
  for (const x of items) {
    const k = key(x, i++)
    ;(out[k] ??= []).push(x)
  }
  return out
})
// 注意：不要补 URL.canParse —— foliate-js 的 paginator.js 用它有没有来识别旧 iOS 的字体崩溃问题
lack(Array.prototype, 'findLastIndex', function (this: unknown[], fn: (x: unknown, i: number, a: unknown[]) => unknown) {
  for (let i = this.length - 1; i >= 0; i--) if (fn(this[i], i, this)) return i
  return -1
})

const c = globalThis.crypto as Crypto | undefined

if (c && typeof c.randomUUID !== 'function') {
  ;(c as any).randomUUID = () => {
    const b = c.getRandomValues(new Uint8Array(16))
    b[6] = (b[6] & 0x0f) | 0x40
    b[8] = (b[8] & 0x3f) | 0x80
    const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
  }
}

const toBytes = (data: BufferSource): Uint8Array =>
  data instanceof Uint8Array
    ? data
    : ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data as ArrayBuffer)

/** 把消息补齐成 64 字节的整数倍（末尾写入比特长度，大端） */
function pad(msg: Uint8Array): Uint8Array {
  const len = msg.length
  const total = (((len + 8) >> 6) + 1) << 6
  const out = new Uint8Array(total)
  out.set(msg)
  out[len] = 0x80
  const bits = len * 8
  const dv = new DataView(out.buffer)
  dv.setUint32(total - 8, Math.floor(bits / 0x100000000))
  dv.setUint32(total - 4, bits >>> 0)
  return out
}

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

export function sha256(msg: Uint8Array): Uint8Array {
  const p = pad(msg)
  const dv = new DataView(p.buffer)
  const w = new Uint32Array(64)
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19
  for (let off = 0; off < p.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4)
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2]
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let a = h0, b = h1, c2 = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + K256[i] + w[i]) | 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c2) ^ (b & c2)
      const t2 = (S0 + maj) | 0
      h = g; g = f; f = e; e = (d + t1) | 0; d = c2; c2 = b; b = a; a = (t1 + t2) | 0
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c2) | 0; h3 = (h3 + d) | 0
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0
  }
  const out = new Uint8Array(32)
  const odv = new DataView(out.buffer)
  ;[h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => odv.setUint32(i * 4, v >>> 0))
  return out
}

export function sha1(msg: Uint8Array): Uint8Array {
  const p = pad(msg)
  const dv = new DataView(p.buffer)
  const w = new Uint32Array(80)
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0
  for (let off = 0; off < p.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4)
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]
      w[i] = (x << 1) | (x >>> 31)
    }
    let a = h0, b = h1, c2 = h2, d = h3, e = h4
    for (let i = 0; i < 80; i++) {
      let f: number, k: number
      if (i < 20) (f = (b & c2) | (~b & d)), (k = 0x5a827999)
      else if (i < 40) (f = b ^ c2 ^ d), (k = 0x6ed9eba1)
      else if (i < 60) (f = (b & c2) | (b & d) | (c2 & d)), (k = 0x8f1bbcdc)
      else (f = b ^ c2 ^ d), (k = 0xca62c1d6)
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0
      e = d; d = c2; c2 = (b << 30) | (b >>> 2); b = a; a = t
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c2) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0
  }
  const out = new Uint8Array(20)
  const odv = new DataView(out.buffer)
  ;[h0, h1, h2, h3, h4].forEach((v, i) => odv.setUint32(i * 4, v >>> 0))
  return out
}

if (c && !c.subtle) {
  const digest = async (algo: AlgorithmIdentifier, data: BufferSource): Promise<ArrayBuffer> => {
    const name = (typeof algo === 'string' ? algo : algo.name).toUpperCase().replace('-', '')
    const bytes = toBytes(data)
    const out = name === 'SHA256' ? sha256(bytes) : name === 'SHA1' ? sha1(bytes) : null
    if (!out) throw new Error(`digest: 不支持的算法 ${name}`)
    return out.buffer as ArrayBuffer
  }
  try {
    Object.defineProperty(c, 'subtle', { value: { digest }, configurable: true })
  } catch (e) {
    console.warn('补 crypto.subtle 失败', e)
  }
}

/** 复制文字：有 Clipboard API 就用，没有（非安全上下文）就退回 execCommand */
export async function copyText(text: string): Promise<void> {
  // iOS 应用：直接写系统剪贴板（WKWebView 里 execCommand 在阅读页的 iframe 选区下经常复制不上）
  // 先同步判断：其他平台不能在复制前插入 await，否则会丢掉“用户点击”的上下文，浏览器拒绝复制
  const ua = navigator.userAgent
  if ('__TAURI_INTERNALS__' in window && (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1))) {
    const { iosCall } = await import('./ios')
    return void (await iosCall('copyText', { text }))
  }
  if (navigator.clipboard?.writeText) {
    try {
      return await navigator.clipboard.writeText(text)
    } catch {
      /* 退回下面的办法 */
    }
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0'
  document.body.appendChild(ta)
  ta.focus({ preventScroll: true })
  ta.select()
  ta.setSelectionRange(0, text.length)
  const ok = document.execCommand('copy')
  ta.remove()
  if (!ok) throw new Error('复制失败')
}
