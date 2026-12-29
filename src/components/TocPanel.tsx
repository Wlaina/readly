import { isEink } from '../lib/eink'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../lib/i18n'

export interface TocItem {
  label: string
  href: string
  subitems?: TocItem[] | null
}

interface Node {
  /** 在整棵目录里的唯一标识（按位置编号，如 "3" 或 "3.12"） */
  id: string
  label: string
  href: string
  depth: number
  /** 有下级的条目是“卷”：点它是展开/收起，不是跳转 */
  group: boolean
  /** 所有上级卷的 id */
  parents: string[]
  /** 这一卷里（含各级下级）一共有多少章 */
  count: number
}

function build(items: TocItem[], depth = 0, prefix = '', parents: string[] = [], out: Node[] = []) {
  items.forEach((it, i) => {
    const id = prefix ? `${prefix}.${i}` : String(i)
    const group = !!it.subitems?.length
    const node: Node = { id, label: it.label?.trim() || tr('（无标题）'), href: it.href, depth, group, parents, count: 0 }
    out.push(node)
    if (group) {
      const before = out.length
      build(it.subitems!, depth + 1, id, [...parents, id], out)
      node.count = out.slice(before).filter(n => !n.group).length
    }
  })
  return out
}

const THUMB = 44

/**
 * 目录面板要多宽才能把卷名、章名完整显示在一行：量出最长的一行（含缩进、卷的箭头和章数），
 * 面板按它变宽（最窄 320、最宽 640，手机上不超过屏幕，放不下的再折成两行）
 */
export function tocWidth(toc: TocItem[]): number {
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) return 320
  const family = getComputedStyle(document.body).fontFamily
  let max = 0
  const walk = (items: TocItem[], depth: number) => {
    for (const it of items) {
      const group = !!it.subitems?.length
      ctx.font = `${group ? 500 : 400} 14px ${family}`
      // 左右内边距 20 + 缩进 + 箭头 21 + 章数 / 进度 52
      const w = ctx.measureText(it.label?.trim() ?? '').width + 20 + depth * 16 + (group ? 21 : 0) + 52
      if (w > max) max = w
      if (group) walk(it.subitems!, depth + 1)
    }
  }
  walk(toc, 0)
  // 面板左右边距 36、列表右侧的进度条 30
  return Math.round(Math.min(640, Math.max(320, max + 66)))
}

/**
 * 目录：
 * - 有分卷的书：卷可以展开/收起（点卷名只展开，不跳转）；打开时自动展开正在读的那一卷
 * - 右侧可拖动的进度条上标出每一卷的位置（小刻度），正在读的那一卷高亮，“上次读到”是圆点
 * - 没有分卷的书就是一张平铺的列表（数千章也流畅）
 */
export default function TocPanel({
  toc,
  current,
  fraction,
  onGo,
}: {
  toc: TocItem[]
  current: string
  fraction: number
  onGo: (href: string) => void
}) {
  const nodes = useMemo(() => build(toc), [toc])
  const hasGroups = useMemo(() => nodes.some(n => n.group), [nodes])
  // 卷和它的第一章常常指向同一个位置：优先认章节，高亮才会落在章节那一行
  const currentNode = useMemo(() => nodes.find(n => n.href === current && !n.group) ?? nodes.find(n => n.href === current), [nodes, current])
  /** 正在读的位置所在的最外层卷 */
  const currentVolume = currentNode ? (currentNode.parents[0] ?? (currentNode.group ? currentNode.id : undefined)) : undefined

  // 展开了哪些卷：一开始只展开正在读的那一卷（以及它的上级）
  const [open, setOpen] = useState<Set<string>>(() => new Set(currentNode ? [...currentNode.parents, ...(currentNode.group ? [currentNode.id] : [])] : []))
  // 读到了另一卷（翻页跨卷后再打开目录）：把新的那一卷也展开
  const seen = useRef(currentNode?.id)
  useEffect(() => {
    if (!currentNode || seen.current === currentNode.id) return
    seen.current = currentNode.id
    setOpen(s => (currentNode.parents.every(p => s.has(p)) ? s : new Set([...s, ...currentNode.parents])))
  }, [currentNode])

  const rows = useMemo(() => nodes.filter(n => n.parents.every(p => open.has(p))), [nodes, open])
  const listRef = useRef<HTMLDivElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLElement>(null)
  const [scrollable, setScrollable] = useState(false)
  const [markRatio, setMarkRatio] = useState<number | null>(null)
  /** 每一卷在进度条上的位置 */
  const [ticks, setTicks] = useState<{ id: string; at: number; label: string }[]>([])
  const [dragging, setDragging] = useState(false)
  const bubbleRef = useRef<HTMLSpanElement>(null)

  // 滚动时只挪滑块（直接改样式，不重渲染几百行目录）；卷刻度、上次读到的位置只在列表变化、尺寸变化时重算
  const syncThumb = useCallback(() => {
    const el = listRef.current
    const thumb = thumbRef.current
    if (!el || !thumb) return
    const max = el.scrollHeight - el.clientHeight
    const r = max > 0 ? Math.min(1, Math.max(0, el.scrollTop / max)) : 0
    thumb.style.top = `calc(${r} * (100% - ${THUMB}px))`
  }, [])
  const scrollRaf = useRef(0)
  const onScroll = useCallback(() => {
    if (scrollRaf.current) return
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = 0
      syncThumb()
    })
  }, [syncThumb])
  useEffect(() => () => cancelAnimationFrame(scrollRaf.current), [])
  // 滑块刚出现（列表变得可以滚动）时摆到正确位置
  useLayoutEffect(() => syncThumb())

  const measure = useCallback(() => {
    const el = listRef.current
    if (!el) return
    const max = el.scrollHeight - el.clientHeight
    setScrollable(max > 8)
    syncThumb()
    const spot = (row: HTMLElement) => Math.min(1, Math.max(0, (row.offsetTop - el.clientHeight / 2 + row.offsetHeight / 2) / max))
    const cur = el.querySelector<HTMLElement>('.toc-item.current')
    setMarkRatio(cur && max > 0 ? spot(cur) : null)
    if (max > 0) {
      const next = Array.from(el.querySelectorAll<HTMLElement>('.toc-item.volume[data-depth="0"]'), row => ({ id: row.dataset.id!, at: spot(row), label: row.dataset.label ?? '' }))
      setTicks(prev => (prev.length === next.length && prev.every((t, i) => t.id === next[i].id && Math.abs(t.at - next[i].at) < 0.002) ? prev : next))
    } else setTicks(t => (t.length ? [] : t))
  }, [syncThumb])

  // 打开时把上次读到的章节滚到中间（只在打开、或读到的章节变了的时候；展开/收起别的卷时不乱跳）
  const centered = useRef<string | null>(null)
  useLayoutEffect(() => {
    const el = listRef.current
    const cur = el?.querySelector<HTMLElement>('.toc-item.current')
    if (el && cur && centered.current !== current) {
      centered.current = current
      el.scrollTop = cur.offsetTop - el.clientHeight / 2 + cur.offsetHeight / 2
    }
    measure()
  }, [measure, current, rows])

  useEffect(() => {
    const ro = new ResizeObserver(measure)
    if (listRef.current) ro.observe(listRef.current)
    return () => ro.disconnect()
  }, [measure])

  /** 展开/收起一卷；收起时保持这一卷的标题在原来的位置，不让列表跳走 */
  const toggle = (id: string, row: HTMLElement) => {
    const el = listRef.current
    const before = row.getBoundingClientRect().top
    setOpen(s => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
    requestAnimationFrame(() => {
      const again = el?.querySelector<HTMLElement>(`.toc-item[data-id="${id}"]`)
      if (el && again) el.scrollTop += again.getBoundingClientRect().top - before
    })
  }

  /** 拖动时每帧最多算一次；气泡的字直接改，不让几千行目录跟着重渲染 */
  const dragRaf = useRef(0)
  const dragY = useRef(0)
  const dragTo = (y: number) => {
    dragY.current = y
    if (dragRaf.current) return
    dragRaf.current = requestAnimationFrame(() => {
      dragRaf.current = 0
      scrollToRatio(dragY.current)
    })
  }
  /** 墨水屏：拖的时候列表不动，只在气泡里告诉你会到哪一章（一秒最多换三四次），松手才跳过去 */
  const previewAt = useRef(0)
  const preview = (y: number) => {
    if (Date.now() - previewAt.current < 280) return
    previewAt.current = Date.now()
    scrollToRatio(y, true)
  }
  useEffect(() => () => cancelAnimationFrame(dragRaf.current), [])

  const scrollToRatio = (clientY: number, dry = false) => {
    const rail = railRef.current
    const el = listRef.current
    if (!rail || !el) return
    const rect = rail.getBoundingClientRect()
    const r = Math.min(1, Math.max(0, (clientY - rect.top - THUMB / 2) / (rect.height - THUMB)))
    const top = r * (el.scrollHeight - el.clientHeight)
    if (!dry) el.scrollTop = top
    // 气泡里显示滚到了哪一行（有分卷时带上卷名）
    const mid = (dry ? top : el.scrollTop) + el.clientHeight / 2
    const items = el.querySelectorAll<HTMLElement>('.toc-item')
    let lo = 0
    let hi = items.length - 1
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1
      if (items[m].offsetTop > mid) hi = m - 1
      else lo = m
    }
    if (bubbleRef.current) bubbleRef.current.textContent = items[lo]?.dataset.label ?? ''
  }

  return (
    <div className="toc-wrap">
      <div className="toc-list" ref={listRef} onScroll={onScroll}>
        {rows.map(n => {
          const isCurrent = n.id === currentNode?.id
          const inPath = !!currentNode && (currentNode.parents.includes(n.id) || isCurrent)
          const expanded = open.has(n.id)
          return (
            <button
              key={n.id}
              data-id={n.id}
              data-depth={n.depth}
              data-label={n.label}
              className={`toc-item ${n.group ? 'volume' : ''} ${isCurrent ? 'current' : ''} ${n.group && inPath ? 'reading' : ''}`}
              style={{ paddingLeft: 10 + n.depth * 16 }}
              aria-expanded={n.group ? expanded : undefined}
              onClick={e => (n.group ? toggle(n.id, e.currentTarget) : onGo(n.href))}
            >
              {n.group && (
                <svg className={`toc-caret ${expanded ? 'open' : ''}`} viewBox="0 0 24 24" aria-hidden>
                  <path d="m9 6 6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
              <span className="toc-label">{n.label}</span>
              {n.group && !isCurrent && <span className="toc-count">{n.count}</span>}
              {isCurrent && <span className="toc-here" title={tr('上次读到')}>{(fraction * 100).toFixed(1)}%</span>}
            </button>
          )
        })}
      </div>

      {scrollable && (
        <div
          ref={railRef}
          className={`toc-rail ${dragging ? 'dragging' : ''}`}
          onPointerDown={e => {
            e.currentTarget.setPointerCapture(e.pointerId)
            setDragging(true)
            if (!isEink()) dragTo(e.clientY)
          }}
          onPointerMove={e => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) isEink() ? preview(e.clientY) : dragTo(e.clientY)
          }}
          onPointerUp={e => {
            if (isEink()) scrollToRatio(e.clientY)
            setDragging(false)
          }}
          onPointerCancel={() => setDragging(false)}
        >
          {/* 每一卷一个小刻度；正在读的那一卷更亮更长 */}
          {hasGroups &&
            ticks.map(t => (
              <i key={t.id} className={`toc-tick ${t.id === currentVolume ? 'on' : ''}`} title={t.label} style={{ top: `calc(${t.at} * (100% - ${THUMB}px) + ${THUMB / 2}px)` }} />
            ))}
          {markRatio !== null && (
            <i
              className="toc-mark"
              title={tr('上次读到的章节')}
              style={{ top: `calc(${markRatio} * (100% - ${THUMB}px) + ${THUMB / 2}px)` }}
            />
          )}
          <b className="toc-thumb" ref={thumbRef}>
            {dragging && <span className="toc-bubble" ref={bubbleRef} />}
          </b>
        </div>
      )}
    </div>
  )
}
