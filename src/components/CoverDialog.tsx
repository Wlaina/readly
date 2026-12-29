/**
 * 更换封面：从书里的插图中挑一张（按卷分组），或从本地选一张图片；选中后可以拖动、缩放，框出要当封面的部分。
 * 换过的可以一键恢复原封面。
 * 改的是书籍文件本身（原封面备份在文件里），会写回书籍文件夹、上传云端，其他设备同步后也跟着换。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from '../lib/store'
import type { BookRecord } from '../lib/types'
import { epubImages, type EpubImage } from '../lib/epubedit'
import { frontCoverSpan } from '../lib/sources/download'
import { tr } from '../lib/i18n'
import { isEink } from '../lib/eink'
import { BookCover } from './BookCover'
import { EinkSlider } from './Eink'
import { IconCheck, IconImage, IconMinus, IconPlus, IconX } from './icons'

type Img = { bytes: Uint8Array; type: string }
/** path：书里的哪张图；本地选的图没有 */
type Pick = { img: Img; url: string; path?: string }

/** 本地照片可能很大：长边超过 2400 或超过 2MB 时缩小、转成 JPEG */
async function shrink(img: Img): Promise<Img> {
  try {
    const bmp = await createImageBitmap(new Blob([img.bytes as BlobPart], { type: img.type }))
    const scale = Math.min(1, 2400 / Math.max(bmp.width, bmp.height))
    if (scale === 1 && img.bytes.length < 2 * 1024 * 1024 && /jpeg|png|webp|gif/.test(img.type)) {
      bmp.close()
      return img
    }
    const w = Math.round(bmp.width * scale)
    const h = Math.round(bmp.height * scale)
    const canvas = new OffscreenCanvas(w, h)
    canvas.getContext('2d')!.drawImage(bmp, 0, 0, w, h)
    bmp.close()
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })
    return { bytes: new Uint8Array(await blob.arrayBuffer()), type: 'image/jpeg' }
  } catch {
    return img
  }
}

/** 卷名前面带着书名的（“书名 5”）只显示后面的部分 */
const volLabel = (t: string, book: string) => {
  const rest = book && t.startsWith(book) && t.length > book.length ? t.slice(book.length).trim() : t
  return /^\d+(\.\d+)?$/.test(rest) ? tr('第 {n} 卷', { n: rest }) : rest
}

const urlOf = (img: Img) => URL.createObjectURL(new Blob([img.bytes as BlobPart], { type: img.type }))

/** 裁剪时用的坐标：封面框当作 200 宽（宽 : 高 = 1 : 1.42，和书架上的封面一样），实际显示多大由样式决定 */
const FW = 200
const FH = Math.round(FW * 1.42)
const MAX_ZOOM = 6
type View = { s: number; x: number; y: number }
type Crop = { view: View; w: number; h: number }

/**
 * 裁封面：图片铺满封面框，可以拖动、滚轮 / 双指 / 滑块缩放，选出要当封面的部分。
 * 横向的跨页图一开始就对准正封面（日本轻小说从右往左读，正封面在左边）
 */
function CropBox({ pick, onCrop }: { pick: Pick; onCrop: (c: Crop | null) => void }) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const [view, setView] = useState<View>({ s: 1, x: 0, y: 0 })
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const boxRef = useRef<HTMLDivElement>(null)
  const eink = useStore(s => !!s.settings.eink?.on)
  /** 屏幕像素 → 裁剪坐标 */
  const at = (cx: number, cy: number) => {
    const r = boxRef.current!.getBoundingClientRect()
    const k = FW / (r.width || FW)
    return { x: (cx - r.left) * k, y: (cy - r.top) * k }
  }
  const min = size ? Math.max(FW / size.w, FH / size.h) : 1

  /** 图片要盖满封面框：不能拖出空白，也不能缩得比框小 */
  const clamp = (v: View): View => {
    if (!size) return v
    const s = Math.min(Math.max(v.s, min), min * MAX_ZOOM)
    return { s, x: Math.min(0, Math.max(FW - size.w * s, v.x)), y: Math.min(0, Math.max(FH - size.h * s, v.y)) }
  }
  /** 以框里的 (cx, cy) 为中心缩放到 s */
  const zoomAt = (v: View, s: number, cx: number, cy: number) => clamp({ s, x: cx - ((cx - v.x) * s) / v.s, y: cy - ((cy - v.y) * s) / v.s })

  useEffect(() => {
    let alive = true
    setSize(null)
    ;(async () => {
      const bmp = await createImageBitmap(new Blob([pick.img.bytes as BlobPart], { type: pick.img.type })).catch(() => null)
      if (!bmp) return
      if (!alive) return bmp.close()
      const { width: w, height: h } = bmp
      const s = Math.max(FW / w, FH / h)
      let x = (FW - w * s) / 2
      if (w / h >= 1.3) {
        // 跨页图：对准自动找到的正封面
        const [l, r] = frontCoverSpan(bmp)
        x = Math.min(0, Math.max(FW - w * s, FW / 2 - ((l + r) / 2) * s))
      }
      bmp.close()
      if (!alive) return
      setSize({ w, h })
      setView({ s, x, y: (FH - h * s) / 2 })
    })()
    return () => {
      alive = false
    }
  }, [pick])

  useEffect(() => onCrop(size ? { view, w: size.w, h: size.h } : null), [view, size, onCrop])

  // 滚轮缩放（要阻止页面滚动，所以用原生监听）
  const zoomRef = useRef(zoomAt)
  zoomRef.current = zoomAt
  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const p = at(e.clientX, e.clientY)
      setView(v => zoomRef.current(v, v.s * Math.exp(-e.deltaY * 0.0015), p.x, p.y))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  /** 墨水屏：拖的时候图片不动，把这一段位移攒着，松手一次移到位 */
  const held = useRef<((v: View) => View)[]>([])
  const apply = (fn: (v: View) => View) => (isEink() ? void held.current.push(fn) : setView(fn))
  const onDown = (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId)
    pointers.current.set(e.pointerId, at(e.clientX, e.clientY))
  }
  const onMove = (e: React.PointerEvent) => {
    const ps = pointers.current
    const prev = ps.get(e.pointerId)
    if (!prev) return
    const now = at(e.clientX, e.clientY)
    if (ps.size >= 2) {
      // 双指：按两指距离的变化缩放，以两指中点为中心
      const other = [...ps.entries()].find(([id]) => id !== e.pointerId)![1]
      const d0 = Math.hypot(prev.x - other.x, prev.y - other.y)
      const d1 = Math.hypot(now.x - other.x, now.y - other.y)
      ps.set(e.pointerId, now)
      const cx = (now.x + other.x) / 2
      const cy = (now.y + other.y) / 2
      if (d0 > 0) apply(v => zoomAt(v, (v.s * d1) / d0, cx, cy))
      return
    }
    ps.set(e.pointerId, now)
    apply(v => clamp({ ...v, x: v.x + now.x - prev.x, y: v.y + now.y - prev.y }))
  }
  const onUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId)
    if (pointers.current.size || !held.current.length) return
    const list = held.current
    held.current = []
    setView(v => list.reduce((a, fn) => fn(a), v))
  }
  /** 键盘：方向键挪动，+ - 缩放 */
  const onKey = (e: React.KeyboardEvent) => {
    const d: Record<string, [number, number]> = { ArrowLeft: [-6, 0], ArrowRight: [6, 0], ArrowUp: [0, -6], ArrowDown: [0, 6] }
    if (d[e.key]) setView(v => clamp({ ...v, x: v.x - d[e.key][0], y: v.y - d[e.key][1] }))
    else if (e.key === '+' || e.key === '=') setView(v => zoomAt(v, v.s * 1.1, FW / 2, FH / 2))
    else if (e.key === '-') setView(v => zoomAt(v, v.s / 1.1, FW / 2, FH / 2))
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  const step = (k: number) => setView(v => zoomAt(v, v.s * k, FW / 2, FH / 2))

  return (
    <div className="cover-cropper">
      <div
        ref={boxRef}
        className="cover-crop-box"
        tabIndex={0}
        role="group"
        aria-label={tr('拖动选位置，滚轮、双指或滑块缩放')}
        onKeyDown={onKey}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      >
        {size && (
          <img
            src={pick.url}
            alt=""
            draggable={false}
            style={{
              width: `${((size.w * view.s) / FW) * 100}%`,
              height: `${((size.h * view.s) / FH) * 100}%`,
              left: `${(view.x / FW) * 100}%`,
              top: `${(view.y / FH) * 100}%`,
            }}
          />
        )}
      </div>
      {eink ? (
        <EinkSlider
          label={tr('缩放')}
          disabled={!size}
          value={size ? Math.log(view.s / min) / Math.log(MAX_ZOOM) : 0}
          nudge={0.1}
          onChange={k => setView(v => zoomAt(v, min * Math.pow(MAX_ZOOM, k), FW / 2, FH / 2))}
        />
      ) : (
        <div className="cover-zoom">
          <button className="icon-btn" aria-label={tr('缩小')} disabled={!size} onClick={() => step(1 / 1.2)}>
            <IconMinus />
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.001}
            aria-label={tr('缩放')}
            disabled={!size}
            value={size ? Math.log(view.s / min) / Math.log(MAX_ZOOM) : 0}
            onChange={e => setView(v => zoomAt(v, min * Math.pow(MAX_ZOOM, Number(e.target.value)), FW / 2, FH / 2))}
          />
          <button className="icon-btn" aria-label={tr('放大')} disabled={!size} onClick={() => step(1.2)}>
            <IconPlus />
          </button>
        </div>
      )}
    </div>
  )
}

/** 按裁剪框截出封面；几乎是整张图时直接用原图（不重新压缩） */
async function cropImage(pick: Pick, c: Crop): Promise<Img> {
  const { s, x, y } = c.view
  const sx = -x / s
  const sy = -y / s
  const sw = FW / s
  const sh = FH / s
  if (sw >= c.w * 0.97 && sh >= c.h * 0.97) return pick.img
  const bmp = await createImageBitmap(new Blob([pick.img.bytes as BlobPart], { type: pick.img.type }))
  // 输出最高 2000 像素高，够清楚又不会太大
  const k = Math.min(1, 2000 / sh)
  const ow = Math.max(1, Math.round(sw * k))
  const oh = Math.max(1, Math.round(sh * k))
  const canvas = new OffscreenCanvas(ow, oh)
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, ow, oh)
  bmp.close()
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 })
  return { bytes: new Uint8Array(await blob.arrayBuffer()), type: 'image/jpeg' }
}

/* ---------- 插图网格：滚到眼前才从书里取出来、缩成小图 ---------- */

const THUMB_W = 260
let thumbBusy = 0
const thumbQueue: (() => void)[] = []
async function makeThumb(bytes: Uint8Array, type: string): Promise<string> {
  if (thumbBusy >= 2) await new Promise<void>(r => thumbQueue.push(r))
  thumbBusy++
  try {
    const bmp = await createImageBitmap(new Blob([bytes as BlobPart], { type }))
    // 铺满格子要多大就缩到多大（横向的跨页图按高度算）
    const k = Math.min(1, Math.max(THUMB_W / bmp.width, (THUMB_W * 1.42) / bmp.height))
    const c = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * k)), Math.max(1, Math.round(bmp.height * k)))
    const ctx = c.getContext('2d')!
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(bmp, 0, 0, c.width, c.height)
    bmp.close()
    return URL.createObjectURL(await c.convertToBlob({ type: 'image/webp', quality: 0.8 }))
  } finally {
    thumbBusy--
    thumbQueue.shift()?.()
  }
}

function Thumb({ item, read, on, onPick }: { item: EpubImage; read: (path: string) => Uint8Array | null; on: boolean; onPick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  const [src, setSrc] = useState('')
  useEffect(() => {
    let alive = true
    let url = ''
    const io = new IntersectionObserver(
      es => {
        if (!es.some(e => e.isIntersecting)) return
        io.disconnect()
        const bytes = read(item.path)
        if (!bytes) return
        makeThumb(bytes, item.type)
          // 缩不了的（少见的图片格式）直接用原图
          .catch(() => urlOf({ bytes, type: item.type }))
          .then(u => {
            if (!alive) return URL.revokeObjectURL(u)
            url = u
            setSrc(u)
          })
      },
      { rootMargin: '300px' },
    )
    io.observe(ref.current!)
    return () => {
      alive = false
      io.disconnect()
      if (url) URL.revokeObjectURL(url)
    }
  }, [item, read])
  return (
    <button ref={ref} className={`cover-thumb ${on ? 'on' : ''}`} aria-pressed={on} aria-label={tr('插图')} onClick={onPick}>
      {src && <img src={src} alt="" draggable={false} />}
      {on && (
        <i>
          <IconCheck />
        </i>
      )}
    </button>
  )
}

export default function CoverDialog({ rec, onClose }: { rec: BookRecord; onClose: () => void }) {
  const [book, setBook] = useState<ReturnType<typeof epubImages> | null>(null)
  const [error, setError] = useState('')
  const [pick, setPick] = useState<Pick | null>(null)
  /** 裁剪框现在框住的部分 */
  const crop = useRef<Crop | null>(null)
  const onCrop = useCallback((c: Crop | null) => void (crop.current = c), [])
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const bytes = await useStore.getState().loadBookFile(rec)
        // 先让窗口画出来，再解析（插图多的书要零点几秒）
        await new Promise(r => setTimeout(r, 30))
        if (alive) setBook(epubImages(bytes))
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rec.hash])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  // 只有选中的那张用原图；换了一张或关掉窗口就释放
  useEffect(() => () => void (pick && URL.revokeObjectURL(pick.url)), [pick])

  const candidates = useMemo(() => book?.list.filter(i => !i.isCover) ?? [], [book])
  /** 按卷分组（分不出卷的书只有一组，不显示组名）；正文里没用到的图放在最后“其他图片” */
  const groups = useMemo(() => {
    const out: { title: string; items: EpubImage[] }[] = []
    for (const c of candidates) {
      const title = c.group ?? tr('其他图片')
      const last = out[out.length - 1]
      if (last && last.title === title) last.items.push(c)
      else out.push({ title, items: [c] })
    }
    return out
  }, [candidates])
  const showGroups = groups.length > 1
  const nameOf = (t: string) => volLabel(t, rec.title) || tr('正文插图')

  const choose = (item: EpubImage) => {
    const bytes = book?.read(item.path)
    if (!bytes) return
    const img = { bytes, type: item.type }
    setPick({ img, url: urlOf(img), path: item.path })
  }
  const fromFile = async (f: File | undefined) => {
    if (!f) return
    const img = await shrink({ bytes: new Uint8Array(await f.arrayBuffer()), type: f.type || 'image/jpeg' })
    setPick({ img, url: urlOf(img) })
  }
  const jump = (i: number) => {
    const box = scroller.current
    const el = box?.querySelectorAll('section')[i]
    if (box && el) box.scrollTo({ top: (el as HTMLElement).offsetTop - box.offsetTop })
  }

  const apply = async (p: Pick | null) => {
    if (busy) return
    setBusy(true)
    const img = p ? (crop.current ? await cropImage(p, crop.current).catch(() => p.img) : p.img) : null
    const ok = await useStore.getState().setBookCover(rec.hash, img)
    setBusy(false)
    if (ok) onClose()
  }

  const local = (
    <button className={`cover-thumb cover-local ${pick && !pick.path ? 'on' : ''}`} onClick={() => fileRef.current?.click()}>
      <IconImage />
      <span>{tr('本地图片')}</span>
    </button>
  )

  return (
    <>
      <div className="scrim dim fade-in" style={{ zIndex: 120 }} onClick={onClose} />
      <div className="dialog cover-dialog" role="dialog" aria-modal="true" aria-label={tr('更换封面')}>
        <header className="cover-head">
          <div>
            <h2>{tr('更换封面')}</h2>
            <span>{rec.title}</span>
          </div>
          <button className="icon-btn" aria-label={tr('关闭窗口')} onClick={onClose}>
            <IconX />
          </button>
        </header>

        <div className="cover-body">
          <aside className="cover-stage">
            {pick ? (
              <CropBox pick={pick} onCrop={onCrop} />
            ) : (
              <div className="cover-cropper">
                <div className="cover-crop-box still">
                  <BookCover rec={rec} />
                </div>
              </div>
            )}
            <p>{pick ? tr('拖动选位置，滚轮、双指或滑块缩放') : tr('这是现在的封面，选一张图片来替换')}</p>
          </aside>

          <div className="cover-side">
            {showGroups && (
              <nav className="cover-jump" aria-label={tr('按卷跳转')}>
                {groups.map((g, i) => (
                  <button key={i} className="chip" onClick={() => jump(i)}>
                    <span>{nameOf(g.title)}</span>
                  </button>
                ))}
              </nav>
            )}
            <div className="cover-scroll" ref={scroller}>
              {!showGroups && (
                <div className="cover-grid">
                  {local}
                  {groups[0]?.items.map(c => (
                    <Thumb key={c.path} item={c} read={book!.read} on={pick?.path === c.path} onPick={() => choose(c)} />
                  ))}
                </div>
              )}
              {error ? (
                <p className="cover-empty">{tr('读不出书里的图片：{e}', { e: error })}</p>
              ) : !book ? (
                <p className="cover-empty">{tr('正在读取书里的插图…')}</p>
              ) : !candidates.length ? (
                <p className="cover-empty">{tr('这本书里没有插图，可以从本地选择图片。')}</p>
              ) : null}
              {showGroups &&
                groups.map((g, gi) => (
                  <section key={gi}>
                    <h3>
                      {nameOf(g.title)}
                      <small>{g.items.length}</small>
                    </h3>
                    <div className="cover-grid">
                      {gi === 0 && local}
                      {g.items.map(c => (
                        <Thumb key={c.path} item={c} read={book!.read} on={pick?.path === c.path} onPick={() => choose(c)} />
                      ))}
                    </div>
                  </section>
                ))}
            </div>
          </div>
        </div>

        <footer className="cover-foot">
          {book?.custom ? (
            <button className="btn ghost" disabled={busy} onClick={() => apply(null)}>
              {tr('恢复原封面')}
            </button>
          ) : (
            <span className="cover-note">{tr('原封面会留在书籍文件里，随时可以恢复')}</span>
          )}
          <div>
            <button className="btn" onClick={onClose}>
              {tr('取消')}
            </button>
            <button className="btn primary" disabled={busy || !pick} onClick={() => pick && apply(pick)}>
              {busy ? tr('保存中…') : tr('使用这张')}
            </button>
          </div>
        </footer>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          onChange={e => {
            void fromFile(e.target.files?.[0])
            e.target.value = ''
          }}
        />
      </div>
    </>
  )
}
