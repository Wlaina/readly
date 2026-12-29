import { useEffect, useRef, useState } from 'react'
import { useStore, type HeldFiles } from '../lib/store'
import { isMetered, onNetworkChange } from '../lib/net'
import { pushOverlay } from '../lib/overlay'
import { tr } from '../lib/i18n'
import Presence from './Presence'
import { IconCloud, IconDownload, IconWifi } from './icons'

export const fmtMB = (n: number) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1048576))} MB`)

function useMetered() {
  const [m, setM] = useState(isMetered)
  useEffect(() => {
    setM(isMetered())
    const off = onNetworkChange(setM)
    return () => void off()
  }, [])
  return m
}

/** 刚登录、第一次要从云端下很多书：先问，不自己动手。你选之前一本都不会下 */
export default function DownloadPrompt() {
  const held = useStore(s => s.held)
  const reading = useStore(s => s.reading)
  const onboarded = useStore(s => s.settings.onboarded)
  // 关掉就当“以后再说”：这次运行不再弹，同步 → 传输任务里还能选
  const [later, setLater] = useState(false)
  const show = held?.reason === 'ask' && !reading && onboarded !== false && !later
  return <Presence show={show}>{show && held && <Prompt held={held} onLater={() => setLater(true)} />}</Presence>
}

function Prompt({ held, onLater }: { held: HeldFiles; onLater: () => void }) {
  const metered = useMetered()
  const decide = useStore.getState().decideFiles
  // 返回键 = 以后再说（开发模式下 effect 会跑两次，用 ref 保证只压一条记录）
  const dismiss = useRef<(() => void) | null>(null)
  const after = useRef<() => void>(onLater)
  useEffect(() => {
    dismiss.current ??= pushOverlay(() => after.current())
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopImmediatePropagation()
      dismiss.current?.()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  const pick = (c: 'now' | 'wifi' | 'demand') => {
    after.current = () => {
      onLater()
      decide(c)
    }
    dismiss.current?.()
  }
  const size = held.downBytes ? fmtMB(held.downBytes) : ''
  return (
    <>
      <div className="scrim dim fade-in" style={{ zIndex: 100 }} />
      <div className="dialog glass dl-prompt" role="dialog" aria-modal="true" aria-label={tr('云端有 {n} 本书', { n: held.down })} style={{ zIndex: 101 }}>
        <h2>{tr('云端有 {n} 本书', { n: held.down })}</h2>
        <p>
          {size ? tr('全部下载大约 {size}。', { size }) : ''}
          {metered ? tr('你现在用的是流量，所以先停在这里等你决定。') : tr('阅读进度和时长已经同步好了，书的文件由你决定什么时候下。')}
        </p>
        <div className="dl-choices">
          {metered && (
            <button className="dl-choice on" autoFocus onClick={() => pick('wifi')}>
              <IconWifi />
              <span>
                <b>{tr('连上 Wi‑Fi 再下载')}</b>
                <small>{tr('推荐。连上后自动开始；这之前想看哪本，点开就单独下哪本')}</small>
              </span>
            </button>
          )}
          <button className={`dl-choice ${metered ? '' : 'on'}`} autoFocus={!metered} onClick={() => pick('now')}>
            <IconDownload />
            <span>
              <b>{metered ? tr('现在就用流量下载') : tr('全部下载')}</b>
              <small>{metered ? (size ? tr('会用掉大约 {size} 流量', { size }) : tr('会用掉不少流量')) : tr('以后云端有新书也自动下载')}</small>
            </span>
          </button>
          <button className="dl-choice" onClick={() => pick('demand')}>
            <IconCloud />
            <span>
              <b>{tr('点开哪本下哪本')}</b>
              <small>{tr('书架上照样能看到所有书，最省空间')}</small>
            </span>
          </button>
        </div>
        <div className="btn-row" style={{ justifyContent: 'space-between' }}>
          <span className="dl-note">{tr('以后可以在 同步 → 同步设置 里改')}</span>
          <button className="btn ghost" onClick={() => dismiss.current?.()}>
            {tr('以后再说')}
          </button>
        </div>
      </div>
    </>
  )
}

/** 传输任务页顶部：说明哪些书还没传、为什么，以及“现在就传” */
export function HeldBanner() {
  const held = useStore(s => s.held)
  const decide = useStore.getState().decideFiles
  if (!held || (!held.down && !held.up)) return null
  const bytes = held.downBytes + held.upBytes
  const size = bytes ? `（${fmtMB(bytes)}）` : ''
  const n = held.down + held.up
  const text =
    held.reason === 'demand'
      ? tr('{n} 本书只在云端{size}，点开时才下载', { n, size })
      : held.reason === 'saver'
        ? tr('省流模式：{n} 本书{size}等连上 Wi‑Fi 再传', { n, size })
        : tr('云端有 {n} 本书{size}还没下载', { n, size })
  return (
    <div className="held-banner">
      <IconWifi />
      <span>{text}</span>
      <div className="btn-row">
        {held.reason === 'ask' && (
          <button className="btn" onClick={() => decide('demand')}>
            {tr('点开再下')}
          </button>
        )}
        <button className="btn primary" onClick={() => decide('now')}>
          {held.reason === 'saver' ? tr('现在就传') : tr('全部下载')}
        </button>
      </div>
    </div>
  )
}
