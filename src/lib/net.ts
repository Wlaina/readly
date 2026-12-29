/**
 * 现在用的是不是流量（按流量计费的网络）。
 * 安卓问系统（MainActivity 的 isMetered，Wi-Fi 热点被标成“按流量计费”时也算）；iOS 由 Swift 插件主动推过来；
 * 都没有时用浏览器的 Network Information，仍不知道就当作不是。
 */
import { isIOSApp, iosCall } from './ios'

interface NetInfo {
  type?: string
  saveData?: boolean
  addEventListener?: (t: 'change', fn: () => void) => void
}
const w = window as unknown as {
  ReadlyAndroid?: { isMetered?: () => boolean }
  /** 原生层在网络切换时调用；开发时也可以手动调用来模拟 */
  __readlyNetwork?: (metered: boolean) => void
}
const info = (navigator as unknown as { connection?: NetInfo }).connection

/** 原生层推过来的结果；还没推过时为 null，现问 */
let pushed: boolean | null = null

export function isMetered(): boolean {
  if (pushed !== null) return pushed
  try {
    const v = w.ReadlyAndroid?.isMetered?.()
    if (typeof v === 'boolean') return v
  } catch {
    /* 旧版原生层没有这个接口 */
  }
  return !!info && (info.type === 'cellular' || info.saveData === true)
}

const listeners = new Set<(metered: boolean) => void>()
/** 从流量换到 Wi-Fi（或反过来）时通知 */
export function onNetworkChange(fn: (metered: boolean) => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

let last: boolean | null = null
function changed() {
  const now = isMetered()
  if (now === last) return
  last = now
  for (const fn of listeners) fn(now)
}

export function initNetwork() {
  last = isMetered()
  w.__readlyNetwork = m => {
    pushed = m
    changed()
  }
  info?.addEventListener?.('change', changed)
  if (isIOSApp) iosCall('watchNetwork').catch(() => {})
}
