/**
 * 封面图：书架上用缩小后的图（解码快、占内存少，上百本书也不会让系统回收后整页重画），
 * 单本模式用大一点的图。同一本书同一种尺寸只生成一次；封面更新时作废。
 */
import { paths, readBytes, removeFile, writeBytes } from './storage'

export type CoverSize = 'thumb' | 'large'
/** 缩略图最长的宽度（像素）：原图不比它大多少时直接用原图 */
const MAX_W: Record<CoverSize, number> = { thumb: 360, large: 960 }

const urls = new Map<string, string>()
const loading = new Map<string, Promise<string | null>>()
const colorCache = new Map<string, string>()
const key = (hash: string, size: CoverSize) => `${hash}|${size}`

/** 等某张封面准备好的人：别处（例如轮播的预加载）把它读出来时，立刻通知到正在显示占位的封面组件 */
const waiters = new Map<string, Set<(url: string) => void>>()
export function onCoverReady(hash: string, size: CoverSize, cb: (url: string) => void): () => void {
  const k = key(hash, size)
  let set = waiters.get(k)
  if (!set) waiters.set(k, (set = new Set()))
  set.add(cb)
  return () => {
    set!.delete(cb)
    if (!set!.size && waiters.get(k) === set) waiters.delete(k)
  }
}

/** 已经准备好的封面地址（没有就返回 undefined，不触发读取） */
export function peekCover(hash: string, size: CoverSize = 'thumb') {
  const k = key(hash, size)
  const url = urls.get(k)
  // 挪到最后：清理时先清最久没用到的
  if (url) urls.delete(k), urls.set(k, url)
  return url
}

/** 内存里最多留多少张封面；更早的释放掉，再用到时从磁盘读缩好的图 */
const KEEP: Record<CoverSize, number> = { thumb: 400, large: 24 }
function trim(size: CoverSize) {
  const keys = [...urls.keys()].filter(k => k.endsWith(`|${size}`))
  for (const k of keys.slice(0, Math.max(0, keys.length - KEEP[size]))) {
    URL.revokeObjectURL(urls.get(k)!)
    urls.delete(k)
  }
}

/** 正在删除某本书磁盘上的缩略图：重新读取前要等它删完，否则会读到旧图 */
const clearing = new Map<string, Promise<unknown>>()
/** 正在把缩略图写进磁盘：作废时要等它写完再删，否则旧图会在删除之后又落到磁盘上 */
const saving = new Map<string, Promise<unknown>>()

export function invalidateCover(hash: string) {
  for (const size of ['thumb', 'large'] as CoverSize[]) {
    const k = key(hash, size)
    const url = urls.get(k)
    if (url) URL.revokeObjectURL(url)
    urls.delete(k)
    loading.delete(k)
  }
  colorCache.delete(hash)
  backdropCache.delete(hash)
  const job = Promise.all(
    (['thumb', 'large'] as CoverSize[]).map(async size => {
      await saving.get(key(hash, size))
      await removeFile(paths.coverCache(hash, size)).catch(() => {})
    }),
  ).finally(() => {
    if (clearing.get(hash) === job) clearing.delete(hash)
  })
  clearing.set(hash, job)
}

/* 同时最多处理 3 张：快速滚动书架时不会一下子解码几十张原图 */
let active = 0
const waiting: (() => void)[] = []
async function limit<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= 3) await new Promise<void>(r => waiting.push(r))
  active++
  try {
    return await fn()
  } finally {
    active--
    waiting.shift()?.()
  }
}

async function shrink(blob: Blob, maxW: number): Promise<Blob> {
  if (typeof createImageBitmap !== 'function') return blob
  const bmp = await createImageBitmap(blob)
  try {
    if (bmp.width <= maxW * 1.2) return blob
    const w = maxW
    const h = Math.max(1, Math.round((bmp.height * w) / bmp.width))
    if (typeof OffscreenCanvas === 'function') {
      const c = new OffscreenCanvas(w, h)
      const ctx = c.getContext('2d')
      if (!ctx) return blob
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(bmp, 0, 0, w, h)
      return await c.convertToBlob({ type: 'image/webp', quality: 0.86 })
    }
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    const ctx = c.getContext('2d')
    if (!ctx) return blob
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(bmp, 0, 0, w, h)
    return await new Promise<Blob>(res => c.toBlob(b => res(b ?? blob), 'image/webp', 0.86))
  } finally {
    bmp.close()
  }
}

/** 读取并准备一张封面；没有封面文件时返回 null */
export function loadCover(hash: string, size: CoverSize = 'thumb'): Promise<string | null> {
  const k = key(hash, size)
  const ready = urls.get(k)
  if (ready) return Promise.resolve(ready)
  let p = loading.get(k)
  if (!p) {
    p = limit(async () => {
      await clearing.get(hash)
      // 先看磁盘上有没有上次缩好的图：有就直接用，不用再读原图、解码、缩小（开书架、滑到远处的书都快得多）
      const cachePath = paths.coverCache(hash, size)
      const cached = await readBytes(cachePath).catch(() => null)
      let out: Blob
      if (cached?.byteLength) out = new Blob([cached as BlobPart], { type: 'image/webp' })
      else {
        const bytes = await readBytes(paths.cover(hash))
        if (!bytes) return null
        const src = new Blob([bytes as BlobPart])
        out = src
        try {
          out = await shrink(src, MAX_W[size])
        } catch {
          /* 缩小失败（图片格式特殊等）：直接用原图 */
        }
        // 确实缩小了才存盘（原图本来就小的，下次直接读原图）
        if (out !== src && loading.get(k) === p) {
          const small = out
          const job = small
            .arrayBuffer()
            .then(b => writeBytes(cachePath, new Uint8Array(b)))
            .catch(() => {})
            .finally(() => saving.get(k) === job && saving.delete(k))
          saving.set(k, job)
        }
      }
      // 读取途中封面被更新（作废）了：这次的结果不要
      if (loading.get(k) !== p) return null
      const url = URL.createObjectURL(out)
      // 大图先在后台解码好再交出去：单本模式滑到这本时直接拿解码好的图，不在滑动的那一帧里现场解码（会掉帧）
      if (size === 'large') {
        try {
          const img = new Image()
          img.src = url
          await img.decode()
        } catch {
          /* 解码失败也照常交出去，由显示时再解码 */
        }
        if (loading.get(k) !== p) {
          URL.revokeObjectURL(url)
          return null
        }
      }
      urls.set(k, url)
      trim(size)
      for (const cb of [...(waiters.get(k) ?? [])]) cb(url)
      return url
    }).finally(() => {
      if (loading.get(k) === p) loading.delete(k)
    })
    loading.set(k, p)
  }
  return p
}

const backdropCache = new Map<string, string>()

/** 提高饱和度（和 CSS saturate() 同一个矩阵） */
function saturate(px: Uint8ClampedArray, k: number) {
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i], g = px[i + 1], b = px[i + 2]
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
    px[i] = l + (r - l) * k
    px[i + 1] = l + (g - l) * k
    px[i + 2] = l + (b - l) * k
  }
}

/** 横竖各做一遍盒式模糊（边缘按最近的像素延伸）；连做三遍接近高斯模糊 */
function boxBlur(px: Uint8ClampedArray, w: number, h: number, r: number) {
  const tmp = new Float32Array(Math.max(w, h) * 3)
  const pass = (len: number, lines: number, at: (line: number, i: number) => number) => {
    const n = 2 * r + 1
    for (let line = 0; line < lines; line++) {
      for (let i = 0; i < len; i++) {
        const o = at(line, i)
        tmp[i * 3] = px[o]
        tmp[i * 3 + 1] = px[o + 1]
        tmp[i * 3 + 2] = px[o + 2]
      }
      let sr = 0, sg = 0, sb = 0
      for (let k = -r; k <= r; k++) {
        const j = Math.min(len - 1, Math.max(0, k)) * 3
        sr += tmp[j]; sg += tmp[j + 1]; sb += tmp[j + 2]
      }
      for (let i = 0; i < len; i++) {
        const o = at(line, i)
        px[o] = sr / n
        px[o + 1] = sg / n
        px[o + 2] = sb / n
        const add = Math.min(len - 1, i + r + 1) * 3
        const sub = Math.max(0, i - r) * 3
        sr += tmp[add] - tmp[sub]
        sg += tmp[add + 1] - tmp[sub + 1]
        sb += tmp[add + 2] - tmp[sub + 2]
      }
    }
  }
  pass(w, h, (y, x) => (y * w + x) * 4)
  pass(h, w, (x, y) => (y * w + x) * 4)
}

/**
 * 单本模式的背景图：把封面缩成很小的一张（约 36×54），再用 CSS 放大铺满——缩小本身就是最便宜的模糊，
 * 不用在整屏上跑实时模糊滤镜。没有封面的书用生成封面的颜色做一张渐变。
 */
export async function coverBackdrop(hash: string, hasCover: boolean): Promise<string | null> {
  const hit = backdropCache.get(hash)
  if (hit) return hit
  const c = document.createElement('canvas')
  // 在画布里一次性模糊好（96×144 放大到整屏仍然柔和），页面上不再跑实时模糊滤镜
  c.width = 96
  c.height = 144
  const ctx = c.getContext('2d')
  if (!ctx) return null
  const url = hasCover ? (peekCover(hash, 'thumb') ?? peekCover(hash, 'large') ?? (await loadCover(hash, 'thumb').catch(() => null))) : null
  let drawn = false
  if (url) {
    try {
      const img = new Image()
      img.src = url
      await img.decode()
      // 不用 ctx.filter：iOS 的 WebKit 不支持画布滤镜，会直接把没模糊的小图放大成马赛克。
      // 自己在 96×144 的像素上做提纯 + 模糊，所有平台效果一致，只要一两毫秒
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      // 透明底的封面：先铺一层底色，否则存成 JPEG 时透明处变成黑块
      ctx.fillStyle = genColors(hash)[1]
      ctx.fillRect(0, 0, 96, 144)
      ctx.drawImage(img, -14, -14, 124, 172)
      const data = ctx.getImageData(0, 0, 96, 144)
      saturate(data.data, 1.35)
      for (let i = 0; i < 3; i++) boxBlur(data.data, 96, 144, 6)
      ctx.putImageData(data, 0, 0)
      drawn = true
    } catch {
      /* 画不出来就用生成封面的颜色 */
    }
  }
  if (!drawn) {
    const [a, b] = genColors(hash)
    const g = ctx.createLinearGradient(0, 0, 96, 144)
    g.addColorStop(0, a)
    g.addColorStop(1, b)
    ctx.fillStyle = g
    ctx.fillRect(0, 0, 96, 144)
  }
  const out = c.toDataURL('image/jpeg', 0.85)
  // 有封面却没画出来（多半是正在换封面、旧图已作废）：这次先用渐变，但不记住，下次重画
  if (drawn || !hasCover) {
    if (backdropCache.size > 200) backdropCache.clear()
    backdropCache.set(hash, out)
  }
  return out
}

/** 生成封面（没有图片的书）用的配色，和书架上看到的一致 */
export const GEN_PALETTE = [
  ['#d97757', '#fff6ec'],
  ['#7d8b6a', '#f4f6ee'],
  ['#c49a5a', '#fffaf0'],
  ['#8c6b5d', '#faf3ee'],
  ['#5e5d59', '#f5f4ed'],
]
export const genColors = (hash: string) => GEN_PALETTE[parseInt(hash.slice(0, 2), 16) % GEN_PALETTE.length]

/**
 * 封面主色：把封面缩到 12×18 像素求平均，再略微提亮提纯，用作单本模式背后的氛围光。
 * 每本书只算一次。
 */
export async function coverColor(hash: string, hasCover = true): Promise<string> {
  const hit = colorCache.get(hash)
  if (hit) return hit
  const url = peekCover(hash, 'thumb') ?? peekCover(hash, 'large') ?? (hasCover ? await loadCover(hash, 'thumb').catch(() => null) : null)
  let color = genColors(hash)[0]
  let real = !hasCover
  if (url) {
    try {
      const img = new Image()
      img.src = url
      await img.decode()
      const c = document.createElement('canvas')
      c.width = 12
      c.height = 18
      const ctx = c.getContext('2d', { willReadFrequently: true })!
      ctx.drawImage(img, 0, 0, 12, 18)
      const d = ctx.getImageData(0, 0, 12, 18).data
      let r = 0
      let g = 0
      let b = 0
      let w = 0
      for (let i = 0; i < d.length; i += 4) {
        // 越鲜艳的像素权重越大，避免被大片白底/黑底稀释
        const max = Math.max(d[i], d[i + 1], d[i + 2])
        const min = Math.min(d[i], d[i + 1], d[i + 2])
        const weight = 0.25 + (max - min) / 255
        r += d[i] * weight
        g += d[i + 1] * weight
        b += d[i + 2] * weight
        w += weight
      }
      const hex = (v: number) => Math.round(Math.min(255, v)).toString(16).padStart(2, '0')
      color = `#${hex(r / w)}${hex(g / w)}${hex(b / w)}`
      real = true
    } catch {
      /* 读不到就用生成封面的颜色 */
    }
  }
  // 有封面却没读到（正在换封面）：这次先用代替的颜色，但不记住
  if (real) colorCache.set(hash, color)
  return color
}
