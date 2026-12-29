import EmblaCarousel, { type EmblaCarouselType } from 'embla-carousel'
import { createPortal } from 'react-dom'
import type { CSSProperties } from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BookRecord } from '../lib/types'
import { motionScale } from '../lib/motion'
import { coverBackdrop, coverColor, loadCover } from '../lib/covers'
import { useStore } from '../lib/store'
import { BookInfo, CarouselItem, Scrubber, clampIdx, useCarouselInput, useCoverWidth, type CarouselProps, type ItemCallbacks } from './carousel-parts'
import { IconChevronL, IconChevronR } from './icons'
import { tr } from '../lib/i18n'

/*
 * 单本模式的封面流。
 *
 * 拖动、惯性、停正由 Embla Carousel（MIT，https://github.com/davidjerleke/embla-carousel）负责；
 * 每本书的姿态按“离正中多远”算，做法来自 Swiper 的 coverflow 效果（MIT，https://github.com/nolimits4web/swiper）。
 *
 * 为什么慢慢切换不会有残影：
 * - 封面始终不透明。两侧变暗靠封面上盖的一层底色（.carousel-shade），不是把封面变成半透明，底下的东西不会透上来。
 * - 两本书交换前后层级的那一刻（各离正中半本）正好互不重叠，看不出跳变。
 * - 封面的位置、转角、明暗、书名的显隐都在同一帧里写，不会有的先到有的后到。
 * - 封面背景等松手之后才换，新图盖在旧图上淡入，旧图不变淡。
 */

/** 离正中 a 本时，封面中心离屏幕中心几个封面宽：半本以内照实，往外逐渐叠紧 */
const place = (a: number) => (a <= 0.5 ? a : a >= 1 ? 0.9 + (a - 1) * 0.6 : 0.5 + (a - 0.5) - (a - 0.5) ** 2 * 0.4)
/** 0→1 平滑过渡 */
const smooth = (k: number) => k * k * (3 - 2 * k)

const motionOff = () => document.documentElement.dataset.motion === 'off'

export default function CoverFlow(props: CarouselProps) {
  const { books, selecting, selected, onOpen, onToggle, onLongPress, onMenu } = props
  const wrapRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<HTMLDivElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLDivElement>(null)
  const embla = useRef<EmblaCarouselType>()

  /** 停在（或松手后将要停在）哪一本；手指按着拖的时候不变 */
  const [active, setActive] = useState(0)
  /** 信息区写的是哪一本 */
  const [shown, setShown] = useState(0)
  const goal = useRef(0)
  /** 此刻最靠近正中的是哪一本 */
  const nearest = useRef(0)
  /** 信息区已经画出来的是哪一本（shown 提交之后才变） */
  const drawn = useRef(0)
  const asked = useRef(0)
  const dragging = useRef(false)
  const moving = useRef(false)
  /** 这次按下时封面正在滑行：按住只是让它停下，不算点开 */
  const caught = useRef(false)
  const win = useRef<[number, number]>([0, -1])
  const zs = useRef<number[]>([])

  /** 按现在的位置摆好附近的几本；更远的整个不渲染（上百本书时省下大量显存） */
  const paint = useCallback((force = false) => {
    const eng = embla.current?.internalEngine()
    const cards = stripRef.current?.children
    if (!eng || !cards?.length) return
    const cw = eng.slideRects[0]?.width
    if (!cw) return
    const n = cards.length
    const pos = (eng.scrollSnaps[0] - eng.offsetLocation.get()) / cw
    const mid = clampIdx(Math.round(pos), n)
    nearest.current = mid

    // 左右各要几本才能铺到屏幕边
    const near = Math.min(8, Math.max(2, Math.ceil((eng.containerRect.width / 2 / cw - 0.4) / 0.6) + 1))
    const lo = Math.max(0, mid - near)
    const hi = Math.min(n - 1, mid + near)
    const [plo, phi] = win.current
    if (force || lo !== plo || hi !== phi) {
      const from = force ? 0 : Math.max(0, Math.min(lo, plo))
      const to = force ? n - 1 : Math.min(n - 1, Math.max(hi, phi))
      for (let i = from; i <= to; i++) cards[i].classList.toggle('far', i < lo || i > hi)
      if (force) zs.current = []
      win.current = [lo, hi]
    }
    for (let i = lo; i <= hi; i++) {
      const d = i - pos // 左负右正
      const a = Math.abs(d)
      const s = Math.sign(d)
      const k = smooth(Math.min(1, a))
      const card = cards[i] as HTMLElement
      const x = (s * place(a) - d) * cw
      card.style.transform = a < 0.0005 ? 'translate3d(0, 0, 0)' : `translate3d(${x.toFixed(2)}px, 0, 0) perspective(1200px) rotateY(${(-s * 15 * k).toFixed(2)}deg) scale(${(1 - 0.17 * k).toFixed(4)})`
      ;(card.lastElementChild as HTMLElement).style.opacity = Math.min(0.78, 0.4 * k + 0.17 * Math.max(0, a - 1)).toFixed(3)
      const z = 50 - Math.round(a)
      if (zs.current[i] !== z) {
        zs.current[i] = z
        card.style.zIndex = String(z)
      }
    }

    // 书名跟着封面走：离开正中就淡出，完全看不见了才换成另一本，再随它靠近正中淡入。
    // 松手后直接换成将要停下的那一本，途经的书不一个个闪过去
    const text = textRef.current
    if (!text) return
    const want = dragging.current ? mid : goal.current
    const o = Math.min(1, Math.max(0, 1 - (Math.abs(pos - drawn.current) - 0.08) / 0.34))
    text.style.opacity = o.toFixed(3)
    if (o === 0 && drawn.current !== want && asked.current !== want) {
      asked.current = want
      setShown(want)
    }
  }, [])

  useLayoutEffect(() => {
    drawn.current = asked.current = shown
    paint()
  }, [shown, paint])

  /** 从 i 开始重新量尺寸、重新摆放（书单变了、窗口变了） */
  const relayout = useCallback(
    (i: number) => {
      const e = embla.current
      if (!e || !viewRef.current?.clientWidth) return
      e.reInit({ startIndex: i })
      dragging.current = moving.current = false
      paint(true)
    },
    [paint],
  )
  const { info, infoH } = useCoverWidth(wrapRef, props, 0, () => relayout(goal.current))

  // 轮播本身的宽度变了（导航栏换到左边、窗口变宽），外面那层的宽度却可能没变：以量到的为准
  useEffect(() => {
    const view = viewRef.current
    if (!view || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      const eng = embla.current?.internalEngine()
      const w = view.clientWidth
      if (eng && w && Math.abs(eng.containerRect.width - w) >= 1) relayout(goal.current)
    })
    ro.observe(view)
    return () => ro.disconnect()
  }, [relayout])

  const goTo = useCallback(
    (i: number, instant = false) => {
      const e = embla.current
      if (!e) return
      const idx = clampIdx(i, e.slideNodes().length)
      const jump = instant || motionOff()
      goal.current = idx
      setActive(idx)
      if (jump) {
        // 直接跳过去：书名在同一次更新里换掉，不先空一下
        drawn.current = asked.current = idx
        setShown(idx)
      }
      e.scrollTo(idx, jump)
      if (jump) {
        moving.current = false
        paint()
      }
    },
    [paint],
  )
  /** 相对“正要去的那本”再走几本：连着按时会累加 */
  const move = useCallback((n: number) => goTo(goal.current + n), [goTo])
  useCarouselInput(wrapRef, { move, goTo, count: books.length, enter: () => books[active] && !selecting && onOpen(books[active]) })

  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view) return
    const dpr = window.devicePixelRatio || 1
    const e = EmblaCarousel(view, {
      // 正中对齐，并且落在整数像素上：停下来时封面不会糊
      align: (viewSize, snapSize) => Math.round(((viewSize - snapSize) / 2) * dpr) / dpr,
      containScroll: false,
      dragFree: true,
      dragThreshold: 8,
      duration: 25,
      // 尺寸和书单的变化由这边统一处理，避免重复测量
      watchResize: false,
      watchSlides: false,
    })
    embla.current = e
    /** 按下时离目标还有多远（本）：滑行途中同方向接着甩，剩下的路程累加上去 */
    let left = 0
    let downAt = 0
    e.on('pointerDown', () => {
      const eng = e.internalEngine()
      caught.current = moving.current
      left = moving.current ? goal.current - (eng.scrollSnaps[0] - eng.location.get()) / eng.slideRects[0].width : 0
      downAt = performance.now()
      dragging.current = true
    })
    e.on('pointerUp', () => {
      // 此刻 Embla 已经按松手的速度算出一个“自由滑行”的终点（dragFree）：换算回速度，甩得越快滑得越远，并停正在某一本上
      const eng = e.internalEngine()
      const cw = eng.slideRects[0].width
      const n = eng.scrollSnaps.length
      dragging.current = false
      const pos = (eng.scrollSnaps[0] - eng.location.get()) / cw
      const v = (eng.location.get() - eng.target.get()) / 620 // px/ms，往后翻为正
      const speed = Math.min(12, Math.abs(v))
      const dir = Math.sign(v)
      let to = (eng.scrollSnaps[0] - eng.target.get()) / cw
      if (speed > 0.12) {
        to = pos + (dir * speed * (260 + 90 * speed)) / cw
        if (left * dir > 0 && performance.now() - downAt < 320) to += left * 0.7
        // 甩了一下至少换一本
        to = dir > 0 ? Math.max(Math.round(to), Math.ceil(pos - 0.02)) : Math.min(Math.round(to), Math.floor(pos + 0.02))
      }
      const idx = clampIdx(Math.round(to), n)
      goal.current = idx
      setActive(idx)
      eng.scrollBody.useFriction(0.68).useDuration(motionOff() ? 0 : Math.min(46, 25 + Math.max(0, Math.abs(idx - pos) - 1) * 3))
      eng.scrollTo.index(idx, 0)
    })
    e.on('scroll', () => {
      const eng = e.internalEngine()
      moving.current = true
      // 只差不到半个像素：直接到位，不再为看不见的位移空转
      if (!dragging.current && Math.abs(eng.target.get() - eng.location.get()) < 0.3) eng.scrollBody.useDuration(0)
      paint()
    })
    e.on('settle', () => {
      moving.current = false
      paint()
    })
    // 用 Tab 键聚焦到某一本
    e.on('slideFocus', () => {
      goal.current = e.selectedScrollSnap()
      setActive(goal.current)
    })
    paint(true)
    return () => {
      e.destroy()
      embla.current = undefined
    }
  }, [paint])

  // 书的顺序或数量变了（刚读完的书排到最前、同步、筛选分类）：让原来正中的那本书仍然在正中
  const order = useMemo(() => books.map(b => b.hash).join(), [books])
  const lastOrder = useRef(order)
  const centerHash = useRef<string>()
  useLayoutEffect(() => {
    if (lastOrder.current === order) return
    lastOrder.current = order
    const want = books.findIndex(b => b.hash === centerHash.current)
    const idx = want >= 0 ? want : clampIdx(goal.current, books.length)
    goal.current = drawn.current = asked.current = idx
    setActive(idx)
    setShown(idx)
    relayout(idx)
  }, [order, books, relayout])
  // 书单刚换、还没重新对齐的那一次渲染：按“原来正中的那本”取，不按旧位置取（否则信息区会先闪成另一本书）
  const stale = lastOrder.current !== order
  const pickRec = (i: number) => (stale && books.find(b => b.hash === centerHash.current)) || books[clampIdx(i, books.length)]
  const rec = pickRec(shown)
  const cur = pickRec(active)
  useEffect(() => {
    centerHash.current = cur?.hash
  })

  // 提前把左右几本的封面准备好：滑过去时封面已经在了，不会先看到一块灰底
  useEffect(() => {
    let idleId = 0
    const t = setTimeout(() => {
      const run = () => {
        for (let i = Math.max(0, active - 3); i <= Math.min(books.length - 1, active + 3); i++) if (books[i].hasCover) loadCover(books[i].hash, 'large').catch(() => {})
      }
      if (typeof requestIdleCallback === 'function') idleId = requestIdleCallback(run, { timeout: 600 })
      else run()
    }, 220)
    return () => {
      clearTimeout(t)
      if (idleId && typeof cancelIdleCallback === 'function') cancelIdleCallback(idleId)
    }
  }, [active, books])

  // 点击、长按等处理函数读最新的值，但列表本身不因为它们变化而重建
  const cb = useRef<ItemCallbacks>(null!)
  cb.current = {
    onTap: (b, i) => {
      if (caught.current) return void (caught.current = false)
      if (selecting) return onToggle(b)
      if (i !== nearest.current) return goTo(i)
      onOpen(b)
    },
    onLongPress,
    onMenu,
  }
  const items = useMemo(
    () => books.map((b, i) => <CarouselItem key={b.hash} rec={b} index={i} selecting={selecting} selected={selected.has(b.hash)} cb={cb} />),
    [books, selecting, selected],
  )

  const backdropOn = useStore(s => !!s.settings.shelfBackdrop)
  return (
    <div className={`carousel-wrap info-${info}`} ref={wrapRef} style={{ '--info-h': `${infoH}px` } as CSSProperties}>
      {backdropOn ? <Backdrop rec={cur} at={viewRef} /> : <Glow rec={cur} />}
      <div className="carousel" ref={viewRef}>
        <div className="carousel-strip" ref={stripRef}>
          {items}
        </div>
      </div>

      {books.length > 1 && (
        <>
          <button className="carousel-arrow left" aria-label={tr('上一本')} disabled={active === 0} onClick={() => move(-1)}>
            <IconChevronL />
          </button>
          <button className="carousel-arrow right" aria-label={tr('下一本')} disabled={active === books.length - 1} onClick={() => move(1)}>
            <IconChevronR />
          </button>
        </>
      )}

      {rec && (
        <div className="carousel-info">
          <div className="carousel-info-in" ref={textRef}>
            <BookInfo rec={rec} info={info} />
          </div>
          {!selecting && (
            <button className="btn primary carousel-open" onClick={() => onOpen(cur)}>
              {cur.progress ? tr('继续阅读') : tr('开始阅读')}
            </button>
          )}
        </div>
      )}

      {books.length > 1 && <Scrubber books={books} active={active} goTo={goTo} />}
    </div>
  )
}

/** 封面模糊渐变背景（设置里可开）：新的一张盖在旧的上面淡入，旧的保持不动，淡完再撤掉 */
function Backdrop({ rec, at }: { rec?: BookRecord; at: React.RefObject<HTMLElement> }) {
  const [host, setHost] = useState<Element | null>(null)
  const [root, setRoot] = useState<Element | null>(null)
  useEffect(() => {
    setHost(at.current?.closest('.page') ?? null)
    setRoot(at.current?.closest('.app') ?? null)
  }, [at])
  // 标题下的小字、没选中的按钮平时是浅灰色，压在彩色背景上看不清：告诉整页“现在有封面背景”，由样式加深
  useEffect(() => {
    if (!host) return
    host.setAttribute('data-backdrop', '')
    return () => host.removeAttribute('data-backdrop')
  }, [host])
  const [layers, setLayers] = useState<{ url: string; id: number }[]>([])
  const id = useRef(0)
  useEffect(() => {
    if (!rec) return
    let alive = true
    // 停一小会儿再换：连着翻的时候不跟着一张张换
    const t = setTimeout(() => {
      coverBackdrop(rec.hash, rec.hasCover).then(url => {
        if (!alive || !url) return
        setLayers(l => (l[l.length - 1]?.url === url ? l : [...l.slice(-2), { url, id: ++id.current }]))
      })
    }, 160)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [rec?.hash, rec?.coverRev, rec?.hasCover])
  useEffect(() => {
    if (layers.length < 2) return
    const t = setTimeout(() => setLayers(l => l.slice(-1)), 700 * motionScale() + 60)
    return () => clearTimeout(t)
  }, [layers])
  if (!root) return null
  return createPortal(
    <div className="carousel-backdrop" aria-hidden>
      {layers.map(l => (
        <i key={l.id} style={{ backgroundImage: `url(${l.url})` }} />
      ))}
    </div>,
    root,
  )
}

/** 氛围光：取当前这本书封面的主色，两层交替淡入淡出，换书时颜色柔和过渡 */
function Glow({ rec }: { rec?: BookRecord }) {
  const [glow, setGlow] = useState<[string, string, 0 | 1]>(['transparent', 'transparent', 0])
  useEffect(() => {
    if (!rec) return
    let alive = true
    // 封面图可能还没加载好：稍等一下再取色
    const t = setTimeout(() => {
      coverColor(rec.hash, rec.hasCover).then(c => {
        if (!alive) return
        setGlow(([a, b, top]) => ((top === 0 ? a : b) === c ? [a, b, top] : top === 0 ? [a, c, 1] : [c, b, 0]))
      })
    }, 140)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [rec?.hash, rec?.coverRev, rec?.hasCover])
  return (
    <div className="carousel-glow" aria-hidden>
      <i style={{ background: `radial-gradient(closest-side, ${glow[0]}, transparent)`, opacity: glow[2] === 0 ? 1 : 0 }} />
      <i style={{ background: `radial-gradient(closest-side, ${glow[1]}, transparent)`, opacity: glow[2] === 1 ? 1 : 0 }} />
    </div>
  )
}
