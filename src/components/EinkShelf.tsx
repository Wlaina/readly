import type { CSSProperties } from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { loadCover } from '../lib/covers'
import { BookInfo, CarouselItem, Scrubber, clampIdx, useCarouselInput, useCoverWidth, type CarouselProps, type ItemCallbacks } from './carousel-parts'
import { IconChevronL, IconChevronR } from './icons'
import { tr } from '../lib/i18n'

const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/**
 * 墨水屏的单本模式：一次只显示一本，不滚动、不跟手。
 *
 * 墨水屏每变一次画面就是一次刷新，所以换一本书必须只变一次：
 * 新封面先在看不见的地方读好、解码好，再和书名、进度、页码在同一帧里一起换上，中间没有空白、也没有“先小图后大图”。
 */
export default function EinkShelf(props: CarouselProps) {
  const { books, selecting, selected, onOpen, onToggle, onLongPress, onMenu } = props
  const wrapRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const { info, infoH } = useCoverWidth(wrapRef, props, 30, () => {})
  const [idx, setIdx] = useState(0)
  /** 正在准备的那一本（还没显示） */
  const [next, setNext] = useState<number | null>(null)
  const want = useRef(0)

  const goTo = useCallback(
    (i: number) => {
      const to = clampIdx(i, books.length)
      if (to === want.current) return
      want.current = to
      setNext(to)
    },
    [books.length],
  )
  const move = useCallback((n: number) => goTo(want.current + n), [goTo])

  // 准备好了再换。最多等 1.2 秒，封面坏了或特别大时也不会按了没反应
  useEffect(() => {
    if (next === null) return
    let alive = true
    const rec = books[next]
    const ready = async () => {
      if (!rec?.hasCover) return
      await loadCover(rec.hash, 'large').catch(() => null)
      // 等封面组件拿到图片地址
      for (let k = 0; k < 10 && alive; k++) {
        const img = stageRef.current?.querySelector<HTMLImageElement>(`[data-book="${rec.hash}"] .cover img:not(.cover-stand)`)
        if (img) return void (await img.decode().catch(() => {}))
        await wait(16)
      }
    }
    Promise.race([ready(), wait(1200)]).then(() => {
      if (!alive) return
      setIdx(next)
      setNext(null)
    })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [next])

  // 书的顺序或数量变了：仍然停在原来那本
  const centerHash = useRef<string>()
  const at = useMemo(() => {
    const same = books[idx]?.hash === centerHash.current ? idx : books.findIndex(b => b.hash === centerHash.current)
    return same >= 0 ? same : clampIdx(idx, books.length)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [books])
  const listRef = useRef(books)
  const cur = listRef.current === books ? clampIdx(idx, books.length) : at
  useLayoutEffect(() => {
    if (listRef.current === books) return
    listRef.current = books
    want.current = at
    setNext(null)
    setIdx(at)
  }, [books, at])
  const rec = books[cur]
  useEffect(() => {
    centerHash.current = rec?.hash
  })

  useCarouselInput(wrapRef, { move, goTo, count: books.length, enter: () => rec && !selecting && onOpen(rec) })

  // 滑动：手指动的时候画面不动，松手才换一本
  const swiped = useRef(false)
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    let x = 0
    let y = 0
    let on = false
    const start = (e: TouchEvent) => {
      swiped.current = false
      on = e.touches.length === 1
      x = e.touches[0].clientX
      y = e.touches[0].clientY
    }
    const end = (e: TouchEvent) => {
      if (!on || e.touches.length) return
      on = false
      const t = e.changedTouches[0]
      const dx = t.clientX - x
      if (Math.abs(dx) < 36 || Math.abs(dx) < Math.abs(t.clientY - y) * 1.2) return
      swiped.current = true
      move(dx < 0 ? 1 : -1)
    }
    el.addEventListener('touchstart', start, { passive: true })
    el.addEventListener('touchend', end)
    return () => {
      el.removeEventListener('touchstart', start)
      el.removeEventListener('touchend', end)
    }
  }, [move])

  const cb = useRef<ItemCallbacks>(null!)
  cb.current = {
    onTap: b => {
      if (swiped.current) return void (swiped.current = false)
      if (selecting) onToggle(b)
      else onOpen(b)
    },
    onLongPress,
    onMenu,
  }

  // 当前这本、正在准备的那本、前后各一本（提前读好，换过去不用等）
  const mounted = [...new Set([cur - 1, cur, cur + 1, next ?? cur])].filter(i => i >= 0 && i < books.length).sort((a, b) => a - b)
  if (!rec) return null
  return (
    <div className={`carousel-wrap eink-shelf info-${info}`} ref={wrapRef} style={{ '--info-h': `${infoH}px` } as CSSProperties}>
      <div className="carousel solo" ref={stageRef}>
        {mounted.map(i => (
          <CarouselItem key={books[i].hash} rec={books[i]} index={i} selecting={selecting} selected={selected.has(books[i].hash)} cb={cb} className={i === cur ? '' : 'waiting'} />
        ))}
      </div>
      <div className="carousel-info">
        <div className="carousel-info-in">
          <BookInfo rec={rec} info={info} />
        </div>
        {!selecting && (
          <button className="btn primary carousel-open" onClick={() => onOpen(rec)}>
            {rec.progress ? tr('继续阅读') : tr('开始阅读')}
          </button>
        )}
      </div>
      {books.length > 1 && (
        <div className="eink-turn">
          <button aria-label={tr('上一本')} disabled={cur === 0} onClick={() => move(-1)}>
            <IconChevronL />
          </button>
          <Scrubber books={books} active={cur} goTo={goTo} onRelease />
          <button aria-label={tr('下一本')} disabled={cur === books.length - 1} onClick={() => move(1)}>
            <IconChevronR />
          </button>
        </div>
      )}
    </div>
  )
}
