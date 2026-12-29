/**
 * 墨水屏模式下的手势：手指动的时候画面一律不动，松手才变，而且一次到位。
 *
 * 普通屏幕上列表跟着手指滚，墨水屏跟不上，只会拖出一片残影、不停地闪。
 * 这里把所有页面、面板、列表的触摸滚动都换成“划一下翻一屏”（样式里用 touch-action: none 关掉了原生滚动）；
 * 横着的长条（分类条、设置标签）也一样，划一下挪一段。翻屏时对齐到整行，不会把一行字切成两半。
 */
import { hasOverlay, isTyping } from './shortcuts'

/** 这些地方自己处理手指的拖动 */
const OWN = 'input[type="range"], .toc-rail, .cover-crop-box, .dock, .carousel-wrap, .eink-slider, .reader-host, .chapter-swipe'
/** 列表里的“一行”：翻屏时不从中间切开 */
const ROW = '.book, .toc-item, .row, .cat-row, .src-card, .src-hit, .ol-card, .task-row, .cover-thumb, .search-hit, .stat-tile, .chart, li, p, h2, h3, .chips, .btn'

const canScroll = (el: Element, axis: 'x' | 'y', dir: 1 | -1) => {
  const cs = getComputedStyle(el)
  if (!/auto|scroll/.test(axis === 'y' ? cs.overflowY : cs.overflowX)) return false
  const [at, size, view] = axis === 'y' ? [el.scrollTop, el.scrollHeight, el.clientHeight] : [el.scrollLeft, el.scrollWidth, el.clientWidth]
  return dir > 0 ? at < size - view - 1 : at > 1
}

/** 看得见的高度：底部导航栏盖住的那一截不算 */
export function visibleHeight(el: HTMLElement) {
  const r = el.getBoundingClientRect()
  const dock = document.querySelector<HTMLElement>('.dock:not(.side)')
  const inSheet = el.closest('.sheet, .dialog')
  const bottom = dock && !inSheet ? Math.min(r.bottom, dock.getBoundingClientRect().top - 6) : r.bottom
  return Math.max(80, bottom - r.top)
}

/** 往下（dir=1）或往上翻一屏 */
export function turnScreen(el: HTMLElement, dir: 1 | -1) {
  const r = el.getBoundingClientRect()
  const view = visibleHeight(el)
  const edge = dir > 0 ? r.top + view - 2 : r.top + 2
  // 边上被切开的那一行：往下翻时让它成为下一屏的第一行，往上翻时成为上一屏的最后一行
  let cut: number | null = null
  for (const k of [0.2, 0.5, 0.8]) {
    const row = document.elementFromPoint(r.left + r.width * k, edge)?.closest(ROW)
    if (!row || !el.contains(row)) continue
    const b = row.getBoundingClientRect()
    if (b.height > view * 0.6 || b.top >= edge || b.bottom <= edge) continue
    const v = dir > 0 ? b.top : b.bottom
    cut = cut === null ? v : dir > 0 ? Math.min(cut, v) : Math.max(cut, v)
  }
  let d = view - 40
  if (cut !== null) d = dir > 0 ? cut - r.top : r.top + view - cut
  el.scrollTop += dir * Math.min(view, Math.max(view * 0.35, d))
}

/** 当前页面里真正在滚动的那一块 */
export const mainScroller = () => {
  const pane = document.querySelector('.tab-pane:not(.inactive)')
  return [...(pane?.querySelectorAll<HTMLElement>('.settings-scroll, .page') ?? [])].find(el => el.scrollHeight > el.clientHeight + 24 && /auto|scroll/.test(getComputedStyle(el).overflowY))
}

export function installEinkTouch(): () => void {
  let start: { x: number; y: number; el: Element } | null = null
  const onStart = (e: TouchEvent) => {
    const t = e.target as Element | null
    start = e.touches.length === 1 && t?.closest && !t.closest(OWN) ? { x: e.touches[0].clientX, y: e.touches[0].clientY, el: t } : null
  }
  const onEnd = (e: TouchEvent) => {
    const s = start
    start = null
    if (!s || e.touches.length) return
    const dx = e.changedTouches[0].clientX - s.x
    const dy = e.changedTouches[0].clientY - s.y
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 28) return
    const axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
    const dir = (axis === 'x' ? dx : dy) < 0 ? 1 : -1
    let n: Element | null = s.el
    while (n && n !== document.body && !canScroll(n, axis, dir)) n = n.parentElement
    if (!n || n === document.body) return
    if (axis === 'y') turnScreen(n as HTMLElement, dir)
    else n.scrollLeft += dir * n.clientWidth * 0.8
  }
  // 实体翻页键、键盘：浏览器自己的翻页是一段平滑滚动，改成一次到位
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || isTyping(e.target) || document.querySelector('.reader') || hasOverlay()) return
    const dir = e.key === 'PageDown' || e.key === 'ArrowDown' ? 1 : e.key === 'PageUp' || e.key === 'ArrowUp' ? -1 : 0
    const el = dir && mainScroller()
    if (!dir || !el) return
    e.preventDefault()
    turnScreen(el, dir)
  }
  const onWheel = (e: WheelEvent) => {
    if (e.ctrlKey || e.defaultPrevented) return
    const now = Date.now()
    e.preventDefault()
    if (now - lastWheel < 260 || Math.abs(e.deltaY) < 8) return
    const dir = e.deltaY > 0 ? 1 : -1
    let n = e.target as Element | null
    while (n && n !== document.body && !canScroll(n, 'y', dir)) n = n.parentElement
    if (!n || n === document.body) return
    lastWheel = now
    turnScreen(n as HTMLElement, dir)
  }
  let lastWheel = 0
  window.addEventListener('touchstart', onStart, { capture: true, passive: true })
  window.addEventListener('touchend', onEnd)
  window.addEventListener('keydown', onKey)
  window.addEventListener('wheel', onWheel, { passive: false })
  return () => {
    window.removeEventListener('touchstart', onStart, true)
    window.removeEventListener('touchend', onEnd)
    window.removeEventListener('keydown', onKey)
    window.removeEventListener('wheel', onWheel)
  }
}
