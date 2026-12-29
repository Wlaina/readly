import { useLayoutEffect, useRef, useState } from 'react'
import { useStore } from '../lib/store'
import { DEFAULT_EINK, type EinkConfig } from '../lib/eink'
import { isAndroid, isIOS } from '../lib/device'
import { tr } from '../lib/i18n'
import { Row, Segmented, Toggle } from './ui'
import { mainScroller, turnScreen, visibleHeight } from '../lib/einktouch'
import { IconChevronL, IconMinus, IconPlus } from './icons'

export function useEink() {
  const e = useStore(s => s.settings.eink) ?? DEFAULT_EINK
  const set = (patch: Partial<EinkConfig>) => useStore.getState().updateSettings(s => ({ ...s, eink: { ...DEFAULT_EINK, ...s.eink, ...patch } }))
  return [e, set] as const
}

/** 墨水屏的各项细节；开关本身由调用方放在前面 */
export function EinkOptions() {
  const [e, set] = useEink()
  return (
    <>
      <Row label={tr('整屏刷新')} hint={tr('翻几页后整屏闪一次，清掉残影；阅读器自带刷新功能时可以关掉')}>
        <Segmented
          value={e.flash}
          options={[
            [0, tr('关')],
            [1, tr('每页')],
            [5, tr('5 页')],
            [10, tr('10 页')],
            [20, tr('20 页')],
          ]}
          onChange={v => set({ flash: v })}
        />
      </Row>
      <Row label={tr('文字加粗')} hint={tr('墨水屏上笔画细的字会发灰，稍微加粗更清楚')}>
        <Segmented
          value={e.bold}
          options={[
            [0, tr('不加粗')],
            [1, tr('稍粗')],
            [2, tr('更粗')],
          ]}
          onChange={v => set({ bold: v })}
        />
      </Row>
      <Row label={tr('黑底白字')} hint={tr('只影响阅读页；阅读页的日间/夜间按钮也是切换它')}>
        <Toggle on={e.invert} onChange={v => set({ invert: v })} />
      </Row>
      <Row label={tr('封面与插图转灰度')} hint={tr('提高对比度，黑白屏上更清楚；彩色墨水屏可以关掉')}>
        <Toggle on={e.gray} onChange={v => set({ gray: v })} />
      </Row>
      {(isAndroid || isIOS) && (
        <Row label={tr('翻页键 / 音量键翻页')} hint={tr('很多阅读器的实体翻页键就是音量键')}>
          <Toggle on={e.keys} onChange={v => set({ keys: v })} />
        </Row>
      )}
    </>
  )
}

/** 墨水屏模式总开关 + 细节 */
export function EinkSection() {
  const [e, set] = useEink()
  return (
    <>
      <Row
        label={tr('墨水屏模式')}
        hint={tr('给墨水屏阅读器用：纯黑白、没有任何动画、翻页一次到位、定期刷新清残影。只对这台设备生效，关掉后原来的外观原样恢复')}
      >
        <Toggle on={e.on} onChange={v => set({ on: v })} />
      </Row>
      {e.on && <EinkOptions />}
    </>
  )
}

/** 书架、设置等长页面：上一屏 / 下一屏按钮，中间是第几屏 */
export function EinkPager({ tab }: { tab: string }) {
  const [at, setAt] = useState<[number, number] | null>(null)
  // 在画出来之前就量好：翻屏条和新页面在同一次刷新里出现，不会晚一步再闪一下
  useLayoutEffect(() => {
    const check = () => {
      const el = mainScroller()
      if (!el) return setAt(null)
      const view = visibleHeight(el)
      const total = Math.max(1, Math.ceil((el.scrollHeight - 40) / view))
      const end = el.scrollTop >= el.scrollHeight - el.clientHeight - 2
      const n = end ? total : Math.min(total, Math.floor(el.scrollTop / (view * 0.8)) + 1)
      setAt(p => (p && p[0] === n && p[1] === total ? p : [n, total]))
    }
    check()
    let t = setTimeout(check, 120)
    const t2 = setTimeout(check, 900)
    const later = () => {
      clearTimeout(t)
      t = setTimeout(check, 200)
    }
    // 翻屏后页码要和内容同一次刷新里变
    const onScroll = (e: Event) => e.target === mainScroller() && check()
    window.addEventListener('resize', later)
    // 换了设置分类、展开了一段、列表读完了：内容长短变了，页码在下一帧跟着变
    let raf = 0
    const mo = new MutationObserver(() => {
      if (!raf) raf = requestAnimationFrame(() => ((raf = 0), check()))
    })
    const pane = document.querySelector('.tab-pane:not(.inactive)')
    if (pane) mo.observe(pane, { childList: true, subtree: true })
    window.addEventListener('scroll', onScroll, true)
    return () => {
      clearTimeout(t)
      clearTimeout(t2)
      cancelAnimationFrame(raf)
      mo.disconnect()
      window.removeEventListener('resize', later)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [tab])
  if (!at) return null
  const go = (dir: 1 | -1) => {
    const el = mainScroller()
    if (el) turnScreen(el, dir)
  }
  return (
    <div className="eink-pager">
      <button aria-label={tr('上一屏')} disabled={at[0] === 1} onClick={() => go(-1)}>
        <IconChevronL />
      </button>
      <span>
        {at[0]}/{at[1]}
      </span>
      <button aria-label={tr('下一屏')} disabled={at[0] === at[1]} onClick={() => go(1)}>
        <IconChevronL />
      </button>
    </div>
  )
}

/**
 * 墨水屏上的滑块：两头是 − / +，点一下走一格；点轨道直接到那里；拖的时候不动，松手才变。
 * （普通滑块跟着手指走，墨水屏上每走一点都是一次刷新）
 */
export function EinkSlider({ value, min = 0, max = 1, nudge, label, disabled, onChange }: { value: number; min?: number; max?: number; nudge?: number; label: string; disabled?: boolean; onChange: (v: number) => void }) {
  const bar = useRef<HTMLDivElement>(null)
  const down = useRef(false)
  const set = (v: number) => onChange(Math.min(max, Math.max(min, v)))
  const step = nudge ?? (max - min) / 20
  const k = Math.min(1, Math.max(0, (value - min) / (max - min || 1)))
  return (
    <div className="eink-slider no-sheet-drag no-swipe" role="group" aria-label={label}>
      <button aria-label={tr('减少')} disabled={disabled || value <= min} onClick={() => set(value - step)}>
        <IconMinus />
      </button>
      <div
        className="eink-bar"
        onPointerDown={e => {
          if (disabled || e.button !== 0) return
          down.current = true
          e.currentTarget.setPointerCapture?.(e.pointerId)
        }}
        onPointerUp={e => {
          if (!down.current) return
          down.current = false
          const r = bar.current!.getBoundingClientRect()
          set(min + Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * (max - min))
        }}
        onPointerCancel={() => (down.current = false)}
      >
        <div ref={bar}>
          <i style={{ width: `${k * 100}%` }} />
        </div>
      </div>
      <button aria-label={tr('增加')} disabled={disabled || value >= max} onClick={() => set(value + step)}>
        <IconPlus />
      </button>
    </div>
  )
}
