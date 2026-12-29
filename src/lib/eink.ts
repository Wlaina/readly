/**
 * 墨水屏模式：叠加在你原来的外观设置之上，关掉后原来的主题、动画、背景原样回来。
 *
 * 墨水屏刷新慢、有残影、只有黑白灰，所以：没有任何动画和半透明；纯黑白、线条代替阴影；
 * 翻页一次到位（不跟手滑动）；每翻几页整屏闪一次黑，把残影清掉。
 * 这个开关只属于这台设备，不随设置同步（同一个账号下可能一台是手机、一台是墨水屏阅读器）。
 */
import type { Behavior, ReaderTheme, ReadingStyle, Settings } from './settings'

export interface EinkConfig {
  on: boolean
  /** 每翻几页整屏刷新一次；0 = 不刷新（阅读器自带刷新功能时可以关掉） */
  flash: number
  /** 文字加粗：0 不加粗，1 稍粗，2 更粗 */
  bold: 0 | 1 | 2
  /** 封面与插图转成灰度并提高对比度（彩色墨水屏可以关掉） */
  gray: boolean
  /** 黑底白字 */
  invert: boolean
  /** 音量键翻页（很多墨水屏阅读器的实体翻页键就是音量键） */
  keys: boolean
}

/** 常见的墨水屏阅读器 / 墨水屏手机：第一次启动时默认打开 */
const EINK_DEVICE = /BOOX|Onyx|Bigme|MEEBook|Likebook|PocketBook|Tolino|iReader|Moaan|InkPalm|Hisense ?A[579]|HLTE\d{3}T|HITV\d{3}C|DuRoBo|Kobo|Kindle/i
export const looksLikeEink = typeof navigator !== 'undefined' && EINK_DEVICE.test(navigator.userAgent)

export const DEFAULT_EINK: EinkConfig = { on: looksLikeEink, flash: 10, bold: 1, gray: true, invert: false, keys: true }

const WHITE: ReaderTheme = { name: '墨水屏', bg: '#ffffff', fg: '#000000', muted: '#555555', link: '#000000', dark: false }
const BLACK: ReaderTheme = { name: '墨水屏', bg: '#000000', fg: '#ffffff', muted: '#aaaaaa', link: '#ffffff', dark: true }

/** 现在是不是墨水屏模式（给不在界面里的代码用；界面里用 useEink） */
export const isEink = () => document.documentElement.dataset.eink !== undefined

/** 墨水屏模式下阅读页实际使用的配色 */
export const einkTheme = (e: EinkConfig) => (e.invert ? BLACK : WHITE)

/** 阅读页实际生效的排版与操作设置（没开墨水屏模式时就是你自己的设置，对象不变） */
export function readerLook(s: Pick<Settings, 'reading' | 'behavior' | 'eink'>): { reading: ReadingStyle; behavior: Behavior; eink: EinkConfig | null } {
  const e = s.eink
  if (!e?.on) return { reading: s.reading, behavior: s.behavior, eink: null }
  return {
    reading: { ...s.reading, overrideColors: true },
    // 上下滚动在墨水屏上是一片残影：固定成左右翻页
    behavior: { ...s.behavior, flow: 'paginated', animated: false, volumeKeys: s.behavior.volumeKeys || e.keys },
    eink: e,
  }
}

/** 注入书页的附加样式 */
export function einkBookCSS(e: EinkConfig) {
  return `
*, *::before, *::after { animation: none !important; transition: none !important; text-shadow: none !important; box-shadow: none !important; }
a, a * { text-decoration: underline !important; }
${e.bold ? `body { -webkit-text-stroke: ${e.bold * 0.28}px currentColor; }` : ''}
${e.gray ? 'img, svg image, video { filter: grayscale(1) contrast(1.15) !important; }' : 'img, svg image, video { filter: none !important; }'}
`
}

let flashing = false
/** 整屏刷新：先全黑再全白，把上一页留下的残影洗掉 */
export function flashScreen() {
  if (flashing) return
  flashing = true
  const el = document.createElement('div')
  el.style.cssText = 'position:fixed;inset:0;z-index:9999;background:#000;pointer-events:none'
  document.body.append(el)
  setTimeout(() => (el.style.background = '#fff'), 130)
  setTimeout(() => {
    el.remove()
    flashing = false
  }, 230)
}
