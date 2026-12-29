/**
 * 把预览开给局域网里的 iPhone 用（npm run dev:phone，配合 src-tauri/src/shell.rs 的测试版外壳）。
 * 本机访问不受影响；别的设备要先带对配对码，拿到 cookie 之后才能读任何文件。
 */
import type { Plugin } from 'vite'
import { randomInt, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const LOOPBACK = /^(::1|127\.|::ffff:127\.)/
/** 就算配对过也不给看：密钥、安装包、备份等 */
export const PRIVATE = ['keystore', 'release', 'backup', '.git', '.claude', 'src-tauri', 'HANDOFF.md']
const MAX_FAILS = 20

/** 配对码存在 node_modules 里（不进仓库），重开预览不变，手机不用重填 */
function pairCode() {
  const dir = resolve(__dirname, 'node_modules/.cache')
  const file = resolve(dir, 'readly-lan-code')
  try {
    const old = readFileSync(file, 'utf8').trim()
    if (/^\d{6}$/.test(old)) return old
  } catch {
    /* 第一次用，还没有 */
  }
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, code)
  return code
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** 反复解码，防止用 %252e 之类绕过 */
function plain(url: string) {
  let s = url
  for (let i = 0; i < 4; i++) {
    try {
      const d = decodeURIComponent(s)
      if (d === s) break
      s = d
    } catch {
      break
    }
  }
  return s.replace(/\\/g, '/').toLowerCase()
}

export const lanGuard = (): Plugin => ({
  name: 'readly-lan-guard',
  apply: 'serve',
  configureServer(server) {
    const code = pairCode()
    let fails = 0
    // 试错太多次就锁住：之后只认已经配对过的设备，直到重开预览
    const paired = new Set<string>()
    // 直接 use（不放进返回的函数里）才会排在 Vite 自己的处理之前
    server.middlewares.use((req, res, next) => {
      const ip = req.socket.remoteAddress ?? ''
      if (LOOPBACK.test(ip)) return next()
      const locked = fails >= MAX_FAILS && !paired.has(ip)
      const end = (status: number, body = '') => {
        res.statusCode = status
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.end(body)
      }
      const url = new URL(req.url ?? '/', 'http://x')
      const key = url.searchParams.get('k')
      if (key !== null && (url.pathname === '/' || url.pathname === '/__readly')) {
        if (locked) return end(429, 'locked')
        if (!same(key, code)) return fails++, end(403, 'bad code')
        paired.add(ip)
        if (url.pathname === '/__readly') return end(200, 'readly')
        res.setHeader('Set-Cookie', `readly_lan=${code}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`)
        res.setHeader('Location', '/')
        return end(302)
      }
      const cookie = /(?:^|;\s*)readly_lan=(\d{6})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1]
      if (locked) return end(429, 'locked')
      if (!cookie || !same(cookie, code)) {
        if (cookie) fails++
        return end(403, 'Readly preview: pair first')
      }
      paired.add(ip)
      const path = plain(req.url ?? '/').split(/[?#]/)[0]
      if (path.split('/').some(p => PRIVATE.some(x => x.toLowerCase() === p.replace(/[. ]+$/, '')))) return end(404)
      next()
    })
    const show = server.printUrls.bind(server)
    server.printUrls = () => {
      show()
      if (server.resolvedUrls?.network.length) console.log(`  ➜  iPhone 测试版：填上面的 Network 地址，配对码 ${code}`)
    }
  },
})
