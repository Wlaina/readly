/**
 * 键盘快捷键：每个动作可以绑定多个按键，用户在 设置 → 快捷键 里修改。
 * 设置里只存改过的动作（settings.shortcuts），没改的用这里的默认值。
 * 按键统一写成 "Ctrl+Shift+K" 这样的字符串；Mac 的 ⌘ 当作 Ctrl。
 */
import { useStore } from './store'
import { browserSupported } from './sources/browser'

export type ShortcutScope = 'global' | 'shelf' | 'reader'
export type ActionId =
  | 'fullscreen'
  | 'tabShelf'
  | 'tabSources'
  | 'tabStats'
  | 'tabSync'
  | 'tabSettings'
  | 'shelfSearch'
  | 'shelfImport'
  | 'nextPage'
  | 'prevPage'
  | 'turnLeft'
  | 'turnRight'
  | 'nextChapter'
  | 'prevChapter'
  | 'toolbar'
  | 'toc'
  | 'notes'
  | 'search'
  | 'look'
  | 'behavior'
  | 'bookmark'
  | 'dark'
  | 'fontUp'
  | 'fontDown'

export interface ShortcutAction {
  id: ActionId
  scope: ShortcutScope
  name: string
  keys: string[]
}

const tabs = (['tabShelf', ...(browserSupported ? ['tabSources'] : []), 'tabStats', 'tabSync', 'tabSettings'] as ActionId[]).map((id, i) => [id, `Ctrl+${i + 1}`] as const)
const tabKey = (id: ActionId) => tabs.filter(t => t[0] === id).map(t => t[1])

export const ACTIONS: ShortcutAction[] = [
  { id: 'nextPage', scope: 'reader', name: '下一页', keys: ['Space', 'PageDown', 'ArrowDown'] },
  { id: 'prevPage', scope: 'reader', name: '上一页', keys: ['Shift+Space', 'PageUp', 'ArrowUp'] },
  { id: 'turnRight', scope: 'reader', name: '向右翻', keys: ['ArrowRight'] },
  { id: 'turnLeft', scope: 'reader', name: '向左翻', keys: ['ArrowLeft'] },
  { id: 'nextChapter', scope: 'reader', name: '下一章', keys: [']'] },
  { id: 'prevChapter', scope: 'reader', name: '上一章', keys: ['['] },
  { id: 'toolbar', scope: 'reader', name: '显示或隐藏阅读工具栏', keys: ['Enter', 'M'] },
  { id: 'toc', scope: 'reader', name: '目录', keys: ['T'] },
  { id: 'notes', scope: 'reader', name: '高亮与笔记', keys: ['N'] },
  { id: 'search', scope: 'reader', name: '书内搜索', keys: ['F', 'Ctrl+F'] },
  { id: 'bookmark', scope: 'reader', name: '添加或删除书签', keys: ['B', 'Ctrl+D'] },
  { id: 'dark', scope: 'reader', name: '切换日间 / 夜间背景', keys: ['D'] },
  { id: 'look', scope: 'reader', name: '阅读外观', keys: ['A'] },
  { id: 'behavior', scope: 'reader', name: '翻页与操作', keys: ['O'] },
  { id: 'fontUp', scope: 'reader', name: '放大字号', keys: ['=', 'Ctrl+='] },
  { id: 'fontDown', scope: 'reader', name: '缩小字号', keys: ['-', 'Ctrl+-'] },
  { id: 'shelfSearch', scope: 'shelf', name: '搜索书架', keys: ['Ctrl+F'] },
  { id: 'shelfImport', scope: 'shelf', name: '导入书籍', keys: ['Ctrl+O'] },
  { id: 'fullscreen', scope: 'global', name: '全屏', keys: ['F11'] },
  { id: 'tabShelf', scope: 'global', name: '切换到书架', keys: tabKey('tabShelf') },
  ...(browserSupported ? [{ id: 'tabSources' as ActionId, scope: 'global' as const, name: '切换到书库', keys: tabKey('tabSources') }] : []),
  { id: 'tabStats', scope: 'global', name: '切换到统计', keys: tabKey('tabStats') },
  { id: 'tabSync', scope: 'global', name: '切换到同步', keys: tabKey('tabSync') },
  { id: 'tabSettings', scope: 'global', name: '切换到设置', keys: tabKey('tabSettings') },
]

export type ShortcutMap = Partial<Record<ActionId, string[]>>

export const keysOf = (a: ShortcutAction, map: ShortcutMap | undefined) => map?.[a.id] ?? a.keys

/** 某个动作现在的第一个按键（按钮的提示文字里用），没有绑定时是空 */
export const firstKey = (id: ActionId) => {
  const a = ACTIONS.find(x => x.id === id)
  const k = a && keysOf(a, useStore.getState().settings.shortcuts)[0]
  return k ? displayKey(k) : ''
}

const MODIFIERS = ['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'Fn', 'Dead', 'Unidentified', 'Process']

/** 键盘事件 → "Ctrl+K"；只按着修饰键时返回空 */
export function comboOf(e: KeyboardEvent): string {
  let k = e.key
  // 中文输入法开着时 key 是 "Process"：改看是哪个物理键
  if (k === 'Process' || k === 'Unidentified') {
    const m = /^(?:Key|Digit)(\w)$/.exec(e.code)
    k = m ? m[1] : e.code === 'Space' ? ' ' : e.code.startsWith('Arrow') || e.code.startsWith('Page') ? e.code : ''
  }
  if (!k || MODIFIERS.includes(k)) return ''
  if (k === ' ') k = 'Space'
  const symbol = k.length === 1 && !/[a-z0-9]/i.test(k)
  if (k.length === 1) k = k.toUpperCase()
  if (k === '+') k = 'Plus'
  // 标点本身已经体现了 Shift（? 就是 Shift+/），不再重复写
  const shift = e.shiftKey && !symbol
  return `${e.ctrlKey || e.metaKey ? 'Ctrl+' : ''}${e.altKey ? 'Alt+' : ''}${shift ? 'Shift+' : ''}${k}`
}

const NAMES: Record<string, string> = {
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Plus: '+',
  Delete: 'Del',
}
export const displayKey = (combo: string) =>
  combo
    .split('+')
    .map(k => NAMES[k] ?? k)
    .join(' + ')

/** 这次按键对应哪个动作 */
export function actionOf(e: KeyboardEvent, scope: ShortcutScope): ActionId | null {
  const combo = comboOf(e)
  if (!combo) return null
  const map = useStore.getState().settings.shortcuts
  return ACTIONS.find(a => a.scope === scope && keysOf(a, map).includes(combo))?.id ?? null
}

/** 两个范围会不会同时起作用（书架和阅读页各管各的，全局的和谁都冲突） */
const overlaps = (a: ShortcutScope, b: ShortcutScope) => a === b || a === 'global' || b === 'global'

/** 给一个动作加上按键：别的动作正在用这个键的话先从那边拿掉。返回新的绑定和被拿掉的那个动作 */
export function bindKey(map: ShortcutMap | undefined, id: ActionId, combo: string): { map: ShortcutMap; from?: ShortcutAction } {
  const next: ShortcutMap = { ...map }
  const target = ACTIONS.find(a => a.id === id)!
  let from: ShortcutAction | undefined
  for (const a of ACTIONS) {
    if (a.id === id || !overlaps(a.scope, target.scope)) continue
    const keys = keysOf(a, next)
    if (!keys.includes(combo)) continue
    next[a.id] = keys.filter(k => k !== combo)
    from = a
  }
  const own = keysOf(target, next)
  if (!own.includes(combo)) next[id] = [...own, combo]
  return { map: next, from }
}

/** 焦点在输入框里：单键快捷键不响应 */
export const isTyping = (t: EventTarget | null) => !!(t as HTMLElement | null)?.closest?.('textarea, [contenteditable="true"], select, input:not([type="checkbox"]):not([type="radio"]):not([type="range"])')
/** 焦点在按钮之类的控件上：Enter / 空格是在按这个控件 */
export const pressesControl = (e: KeyboardEvent) =>
  (e.key === 'Enter' || e.key === ' ') && !!(e.target as HTMLElement | null)?.closest?.('button, a[href], label, summary, input, [role="button"], [role="switch"], [role="checkbox"], [role="tab"]')

/** 有没有弹窗、面板、菜单、引导页盖在上面（正在退场的不算） */
export const hasOverlay = () =>
  [...document.querySelectorAll('.dialog, .sheet, .onboarding, .open-file-dialog, .menu-pop')].some(el => !el.closest('.closing'))
