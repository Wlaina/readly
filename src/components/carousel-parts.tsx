/** 单本模式的公共部件：普通的封面流（CoverFlow）和墨水屏版（EinkShelf）共用 */
import type { CSSProperties, RefObject } from 'react'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BookRecord } from '../lib/types'
import { formatDuration } from '../lib/hooks'
import { useStore } from '../lib/store'
import { hasOverlay, isTyping, pressesControl } from '../lib/shortcuts'
import { consumeLongPress, longPress } from '../lib/longpress'
import { haptic } from '../lib/native'
import { BookCover } from './BookCover'
import { tr } from '../lib/i18n'

export interface CarouselProps {
  books: BookRecord[]
  selecting: boolean
  selected: Set<string>
  onOpen: (rec: BookRecord) => void
  onToggle: (rec: BookRecord) => void
  onLongPress: (rec: BookRecord) => void
  onMenu: (rec: BookRecord, x: number, y: number) => void
}

export const clampIdx = (i: number, n: number) => Math.min(n - 1, Math.max(0, i))

/**
 * 封面宽度：用 JS 量出轮播区域的宽高来算（和 CSS 的容器查询公式相同）。
 * iOS 的 WebKit 有时算不出这个弹性容器的高度，容器查询单位变成 0，封面就缩成最小的 130px。
 * 高度不依赖弹性布局的结果：从轮播区域顶部量到整页内容区的底部（.page 的高度是确定的）。
 *
 * extra：除了封面、信息区之外还要多留的高度。onChange：封面宽度或轮播宽度变了。
 */
export function useCoverWidth(wrapRef: RefObject<HTMLDivElement>, props: unknown, extra: number, onChange: () => void) {
  const info = useStore(s => s.settings.shelfInfo ?? 'full')
  /** 封面下方信息区的高度：书名与进度 / 只有书名 / 只有封面 */
  const infoH = info === 'full' ? 118 : info === 'title' ? 60 : 0
  const changed = useRef(onChange)
  changed.current = onChange
  const applyRef = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => {
    const wrap = wrapRef.current
    const page = wrap?.closest<HTMLElement>('.shelf-single')
    if (!wrap || !page || typeof ResizeObserver === 'undefined') return
    // 和 styles-060.css 里的 @media (max-height: 560px) 一致：屏幕很矮时 CSS 改成固定宽度、允许滚动
    const low = window.matchMedia('(max-height: 560px)')
    let last = ''
    const apply = () => {
      // 宽度为 0：书架页暂时隐藏（切到别的标签页、正在读书），保留上一次的值，免得回来时先缩一下
      const w = wrap.clientWidth
      if (!w) return
      let cw = 0
      if (!low.matches) {
        // 矮屏时可能把页面滚下去过：转回竖屏后回到顶部，否则标题栏卡在屏外、量出来的高度也偏大
        if (page.scrollTop) page.scrollTop = 0
        const pr = page.getBoundingClientRect()
        // 切换页面的缩放动画进行中时 rect 带着缩放：换算回布局尺寸
        const scale = page.clientHeight ? pr.height / page.offsetHeight || 1 : 1
        // 多选时 .page-inner 底部会给浮动的多选栏留出位置：一起扣掉
        const inner = wrap.parentElement
        const pad = (parseFloat(getComputedStyle(page).paddingBottom) || 0) + (inner ? parseFloat(getComputedStyle(inner).paddingBottom) || 0 : 0)
        const h = page.clientHeight - pad - (wrap.getBoundingClientRect().top - pr.top) / scale
        if (h <= 0) return
        cw = Math.round(Math.max(130, Math.min(w * 0.88, (h - 60 - infoH - extra) / 1.5, 460)))
      }
      const key = `${cw}|${w}`
      if (key === last) return
      last = key
      if (cw) wrap.style.setProperty('--cw-js', `${cw}px`)
      else wrap.style.removeProperty('--cw-js')
      changed.current()
    }
    applyRef.current = apply
    apply()
    const ro = new ResizeObserver(apply)
    ro.observe(wrap)
    ro.observe(page)
    const head = page.querySelector('.shelf-head')
    if (head) ro.observe(head)
    // 退出多选后多选栏晚一点才卸载，.page-inner 的底部留白那时才去掉
    if (wrap.parentElement) ro.observe(wrap.parentElement)
    low.addEventListener?.('change', apply)
    return () => {
      ro.disconnect()
      low.removeEventListener?.('change', apply)
      applyRef.current = undefined
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [infoH, extra])
  // 轮播上方的东西变了（分类条出现/消失、多选栏、副标题）不一定触发上面的尺寸监听：书架重新渲染后再核对一次（没变就什么都不做）。
  // 换书时轮播自己的重渲染不核对（props 还是同一个对象），量尺寸会打断动画
  useLayoutEffect(() => applyRef.current?.(), [props])
  return { info, infoH }
}

/** 电脑：方向键换一本，PageUp/PageDown 换五本，Home/End 到头，Enter 打开；滚轮一格一本，滚得快就连着走 */
export function useCarouselInput(
  wrapRef: RefObject<HTMLDivElement>,
  api: { move: (n: number) => void; goTo: (i: number) => void; count: number; enter: () => void },
) {
  const latest = useRef(api)
  latest.current = api
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target as HTMLElement) || pressesControl(e) || document.querySelector('.reader') || hasOverlay()) return
      if (!wrapRef.current || wrapRef.current.closest('.tab-pane.inactive')) return // 书架页被隐藏（在别的标签页）时不响应
      if (e.ctrlKey || e.altKey || e.metaKey) return
      const a = latest.current
      if (e.key === 'ArrowRight') a.move(1)
      else if (e.key === 'ArrowLeft') a.move(-1)
      else if (e.key === 'PageDown') a.move(5)
      else if (e.key === 'PageUp') a.move(-5)
      else if (e.key === 'Home') a.goTo(0)
      else if (e.key === 'End') a.goTo(a.count - 1)
      else if (e.key === 'Enter') a.enter()
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [wrapRef])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    let acc = 0
    let last = 0
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return
      e.preventDefault()
      const now = Date.now()
      const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY
      const d = e.deltaMode === 1 ? raw * 33 : raw
      if (now - last > 200 || acc * d < 0) acc = 0
      last = now
      // 鼠标滚轮一格就是一本；触控板的小步子攒够了再走
      if (Math.abs(d) >= 80) {
        acc = 0
        return latest.current.move(Math.sign(d) * Math.max(1, Math.round(Math.abs(d) / 120)))
      }
      acc += d
      if (Math.abs(acc) < 60) return
      latest.current.move(Math.sign(acc))
      acc = 0
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [wrapRef])
}

/** 书名、作者、进度（设置“封面下方显示”：书名与进度 / 只有书名 / 只有封面） */
export function BookInfo({ rec, info }: { rec: BookRecord; info: string }) {
  const pct = Math.round((rec.progress?.fraction ?? 0) * 100)
  const readMs = Object.values(rec.readStats ?? {}).reduce((a, s) => a + s.ms, 0)
  return (
    <>
      {info !== 'cover' && <h2 className="serif">{rec.title}</h2>}
      {info === 'full' && (
        <>
          <div className="carousel-meta">
            {rec.author || (rec.format === 'txt' ? 'TXT' : tr('佚名'))}
            {readMs > 60_000 && ` · ${tr('已读 {time}', { time: formatDuration(readMs) })}`}
          </div>
          <div className="carousel-progress">
            <div className="progress-line">
              <i style={{ width: `${pct}%` }} />
            </div>
            <span>{rec.progress ? `${pct}%` : tr('未读')}</span>
          </div>
          <div className="carousel-chapter">{rec.progress?.chapter ? tr('读到 {chapter}', { chapter: rec.progress.chapter }) : ' '}</div>
        </>
      )}
    </>
  )
}

/**
 * 位置条：书不多时是一排小圆点（当前那本拉长成胶囊），多了是一根细进度条。
 * 点一下跳到那里；按住左右拖，书跟着飞快地翻过去，上方显示拖到了哪一本。
 * onRelease：墨水屏用——拖的时候书和滑块都不动，只更新数字，松手才跳（每动一下都是一次刷新）。
 */
export function Scrubber({ books, active, goTo, onRelease = false }: { books: BookRecord[]; active: number; goTo: (i: number, instant?: boolean) => void; onRelease?: boolean }) {
  const [drag, setDrag] = useState<number | null>(null)
  const bar = useRef<HTMLDivElement>(null)
  const last = useRef(-1)
  const lastAt = useRef(0)
  const n = books.length
  const at = drag ?? active
  const mark = onRelease ? active : at
  const pick = (x: number, force = false) => {
    const r = bar.current!.getBoundingClientRect()
    const i = clampIdx(Math.round(((x - r.left) / r.width) * (n - 1)), n)
    if (i === last.current) return
    last.current = i
    // 墨水屏：数字一秒最多换三四次
    if (onRelease && !force && Date.now() - lastAt.current < 280) return
    lastAt.current = Date.now()
    haptic(4)
    setDrag(i)
    if (!onRelease) goTo(i, true)
  }
  const end = (commit: boolean) => {
    const i = last.current
    last.current = -1
    setDrag(null)
    if (onRelease && commit && i >= 0) goTo(i, true)
  }
  return (
    <div
      className={`carousel-scrub ${drag !== null ? 'dragging' : ''}`}
      role="slider"
      tabIndex={-1}
      aria-label={tr('切换书')}
      aria-valuemin={1}
      aria-valuemax={n}
      aria-valuenow={at + 1}
      aria-valuetext={tr('第 {i} 本，共 {n} 本', { i: at + 1, n })}
      onPointerDown={e => {
        if (e.button !== 0) return
        e.currentTarget.setPointerCapture?.(e.pointerId)
        pick(e.clientX, true)
      }}
      onPointerMove={e => last.current >= 0 && pick(e.clientX)}
      onPointerUp={() => end(true)}
      onPointerCancel={() => end(false)}
    >
      {n <= 20 && !onRelease ? (
        <div className="carousel-dots" ref={bar}>
          {books.map((b, i) => (
            <i key={b.hash} className={i === at ? 'on' : ''} />
          ))}
        </div>
      ) : (
        <div className="carousel-track" ref={bar}>
          <i style={{ width: `${(mark / Math.max(1, n - 1)) * 100}%` }} />
          <b style={{ left: `${(mark / Math.max(1, n - 1)) * 100}%` }} />
          <span>
            {at + 1} / {n}
          </span>
        </div>
      )}
      {drag !== null && (
        <div className="carousel-bubble glass">
          <b>{books[drag]?.title}</b>
          <span>
            {drag + 1} / {n}
          </span>
        </div>
      )}
    </div>
  )
}

export interface ItemCallbacks {
  /** 点了一张封面 */
  onTap: (rec: BookRecord, index: number) => void
  onLongPress: (rec: BookRecord) => void
  onMenu: (rec: BookRecord, x: number, y: number) => void
}

export const CarouselItem = memo(function CarouselItem({
  rec,
  index,
  selecting,
  selected,
  cb,
  className = '',
  style,
}: {
  rec: BookRecord
  index: number
  selecting: boolean
  selected: boolean
  cb: React.MutableRefObject<ItemCallbacks>
  className?: string
  style?: CSSProperties
}) {
  const press = useMemo(() => longPress(() => cb.current.onLongPress(rec)), [cb, rec])
  return (
    <button
      data-book={rec.hash}
      className={`carousel-item ${className}`}
      style={style}
      aria-label={rec.title}
      onClick={e => {
        if (consumeLongPress()) return
        cb.current.onTap(rec, index)
        e.currentTarget.blur()
      }}
      onContextMenu={e => {
        e.preventDefault()
        // 手指长按也会触发 contextmenu：交给上面的长按计时处理，避免弹两次
        if ((e.nativeEvent as PointerEvent).pointerType === 'touch') return
        cb.current.onMenu(rec, e.clientX, e.clientY)
      }}
      {...press}
    >
      <BookCover rec={rec} large selecting={selecting} selected={selected} />
      <i className="carousel-shade" aria-hidden />
    </button>
  )
})
