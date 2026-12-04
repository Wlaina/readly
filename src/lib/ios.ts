/**
 * iOS 原生功能（src-tauri/plugins/readly-ios 里的 Swift 插件）。
 * 对应安卓的 window.ReadlyAndroid，但 Tauri 的调用都是异步的：要返回值的地方用 iosCall，只发命令的用 iosFire。
 */
import { isIOS } from './device'
import { isTauri } from './storage'

export const isIOSApp = isTauri && isIOS

export async function iosCall<T = unknown>(method: string, args: Record<string, unknown> = {}): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>('plugin:readly-ios|call', { method, args })
}

/** 只发命令、不等结果；出错只记日志 */
export function iosFire(method: string, args: Record<string, unknown> = {}) {
  if (!isIOSApp) return
  iosCall(method, args).catch(e => console.warn(`iOS ${method} 失败`, e))
}

/** 取 Swift 端 resolve(["value": ...]) 里的 value */
export async function iosValue<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
  const r = await iosCall<{ value: T }>(method, args)
  return r?.value as T
}

/** Uint8Array → base64（分块，避免大数组展开参数时栈溢出） */
export function bytesToBase64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}
