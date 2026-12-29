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

/**
 * 手机上看不到控制台：把报错、屏幕尺寸和触摸时的掉帧情况传回电脑的终端。只在别的设备上跑，不含书的内容。
 * 这段代码原样塞进网页，不经过编译，写法保守些。
 */
const REPORTER = `(() => {
  if (/^(localhost|127\\.|tauri\\.)/.test(location.hostname)) return
  let left = 300
  const send = (kind, data) => {
    if (left-- <= 0) return
    fetch('/__readly/log', { method: 'POST', body: JSON.stringify({ kind, data }) }).catch(() => {})
  }
  addEventListener('error', e => send('error', e.message ? e.message + ' @' + String(e.filename).split('/').pop() + ':' + e.lineno : '资源加载失败 ' + (e.target && (e.target.src || e.target.href) || '').slice(0, 120)), true)
  addEventListener('unhandledrejection', e => send('error', '未处理：' + String(e.reason && (e.reason.stack || e.reason.message) || e.reason).slice(0, 400)))
  const raw = console.error
  console.error = (...a) => { raw(...a); send('console', a.map(x => String(x && x.message || x)).join(' ').slice(0, 400)) }
  const screenInfo = () => {
    const d = document.createElement('div')
    d.style.cssText = 'position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)'
    document.body.append(d)
    const inset = getComputedStyle(d).padding
    d.remove()
    send('screen', { win: innerWidth + 'x' + innerHeight, screen: screen.width + 'x' + screen.height, scrollH: document.documentElement.scrollHeight, scrollY: Math.round(scrollY), body: Math.round(document.body.getBoundingClientRect().height), dock: Math.round((document.querySelector('.dock') || document.body).getBoundingClientRect().bottom), dpr: devicePixelRatio, inset, standalone: matchMedia('(display-mode: standalone)').matches || navigator.standalone === true, ua: navigator.userAgent, data: { ...document.documentElement.dataset } })
  }
  addEventListener('load', () => setTimeout(screenInfo, 3000))
  let t = 0, end = 0, on = false, gaps = []
  const loop = now => {
    if (t) gaps.push(now - t)
    t = now
    if (now < end) return requestAnimationFrame(loop)
    on = false
    const slow = gaps.filter(g => g > 34).length
    const worst = Math.round(Math.max(0, ...gaps))
    const where = document.querySelector('.reader') ? '阅读页' : (document.querySelector('.app') || { dataset: {} }).dataset.tab
    if (slow > 1 || worst > 60) send('jank', { where, frames: gaps.length, avg: +(gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(1), slow, worst })
    gaps = []; t = 0
  }
  const touch = () => { end = performance.now() + 900; if (!on) { on = true; requestAnimationFrame(loop) } }
  for (const n of ['touchstart', 'touchmove', 'touchend']) addEventListener(n, touch, { passive: true, capture: true })
})()`

/**
 * iOS 的“主屏幕网页”铺满到状态栏后面时，页面高度仍少算一个状态栏，底下会空出一条。
 * 把 body 撑到整个屏幕高，并让它成为 fixed 元素的参照（transform），底栏、弹窗就都落到真正的底边。
 * html 不能再是 position: fixed：钉住的内容 iOS 只画到少算的那个高度，下面会被切掉。
 * 只在这种情况下生效；装好的应用没有这个问题。
 */
const FILL = `(() => {
  if (!(navigator.standalone === true)) return
  const css = document.createElement('style')
  document.head.append(css)
  let full = 0, width = 0
  const real = Object.getOwnPropertyDescriptor(window, 'innerHeight').get
  Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => full || real.call(window) })
  const fit = () => {
    // 补上之后 iOS 会把 innerHeight 改报成全高，再算就会以为不缺；宽度没变（没转屏）就保持
    if (full && innerWidth === width) return
    const d = document.createElement('div')
    d.style.cssText = 'position:absolute;visibility:hidden;padding-top:env(safe-area-inset-top)'
    document.documentElement.append(d)
    const top = parseFloat(getComputedStyle(d).paddingTop) || 0
    d.remove()
    const h = real.call(window)
    const lack = Math.max(screen.width, screen.height) - h
    const next = innerWidth < h && top > 0 && Math.abs(lack - top) < 6 ? h + lack : 0
    if (next === full) return
    full = next
    width = innerWidth
    css.textContent = full ? 'html{position:static!important;overflow:visible!important;height:' + full + 'px!important}body{position:relative!important;inset:auto!important;height:' + full + 'px!important;transform:translateZ(0)}' : ''
  }
  fit()
  addEventListener('resize', fit)
  addEventListener('load', () => setTimeout(fit, 300))
})()`

export const lanGuard = (): Plugin => ({
  name: 'readly-lan-guard',
  apply: 'serve',
  transformIndexHtml: () => [
    { tag: 'script', children: REPORTER, injectTo: 'head-prepend' },
    // 要等 viewport-fit=cover 生效后才量得到边距，所以放在 body 开头
    { tag: 'script', children: FILL, injectTo: 'body-prepend' },
    // “添加到主屏幕”打开时铺满到状态栏后面，和装好的应用一样；不加的话顶上会留一条黑边
    { tag: 'meta', attrs: { name: 'apple-mobile-web-app-capable', content: 'yes' }, injectTo: 'head' },
    { tag: 'meta', attrs: { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' }, injectTo: 'head' },
    { tag: 'meta', attrs: { name: 'apple-mobile-web-app-title', content: 'Readly 预览' }, injectTo: 'head' },
    { tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/icon.png' }, injectTo: 'head' },
  ],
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
      if (path === '/__readly/log' && req.method === 'POST') {
        let body = ''
        req.on('data', d => (body = (body + d).slice(0, 4000)))
        // 去掉控制字符，手机传来的内容只当文字打印
        req.on('end', () => (console.log(`[手机] ${body.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')}`), end(204)))
        return
      }
      next()
    })
    const show = server.printUrls.bind(server)
    server.printUrls = () => {
      show()
      if (server.resolvedUrls?.network.length) console.log(`  ➜  iPhone 测试版：填上面的 Network 地址，配对码 ${code}`)
    }
  },
})
