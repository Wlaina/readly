import { useEffect, useRef, useState } from 'react'
import { useStore } from '../lib/store'
import { tr } from '../lib/i18n'
import { ACTIONS, bindKey, comboOf, displayKey, keysOf, type ActionId, type ShortcutMap, type ShortcutScope } from '../lib/shortcuts'
import { askConfirm } from '../lib/dialog'
import { Card } from './ui'
import { IconPlus, IconX } from './icons'

const GROUPS: [ShortcutScope, string][] = [
  ['reader', '阅读时'],
  ['shelf', '书架'],
  ['global', '任何页面'],
]

/** 设置 → 快捷键：点 + 再按下想用的键；点按键上的 × 去掉它 */
export default function ShortcutsCard() {
  const map = useStore(s => s.settings.shortcuts)
  const [rec, setRec] = useState<ActionId | null>(null)
  const recRef = useRef(rec)
  recRef.current = rec
  const save = (m: ShortcutMap) => useStore.getState().updateSettings(s => ({ ...s, shortcuts: m }))

  // 正在录入：在最外层把按键截下来，不让界面上的其他快捷键响应
  useEffect(() => {
    if (!rec) return
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (e.key === 'Escape') return setRec(null)
      if (e.repeat) return
      const combo = comboOf(e)
      if (!combo) return // 还只按着 Ctrl / Shift
      const r = bindKey(useStore.getState().settings.shortcuts, rec, combo)
      save(r.map)
      setRec(null)
      if (r.from) useStore.getState().showToast(tr('{key} 原来是“{name}”，已改到这里', { key: displayKey(combo), name: tr(r.from.name) }))
    }
    const cancel = (e: Event) => !(e.target as Element | null)?.closest?.('.key-rec') && setRec(null)
    const blur = () => setRec(null)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', cancel, true)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', cancel, true)
      window.removeEventListener('blur', blur)
    }
  }, [rec])

  const changed = !!map && Object.keys(map).length > 0
  return (
    <>
      <p className="eink-note">{tr('点 + 再按下想用的键，一个动作可以有好几个键。Esc 固定用来返回和关闭菜单；书架上用方向键选书、Enter 打开。')}</p>
      {GROUPS.map(([scope, title]) => (
        <Card key={scope} title={tr(title)}>
          {ACTIONS.filter(a => a.scope === scope).map(a => {
            const keys = keysOf(a, map)
            return (
              <div className="row key-row" key={a.id}>
                <div className="row-label">{tr(a.name)}</div>
                <div className="row-control">
                  {keys.map(k => (
                    <span className="key-cap" key={k}>
                      <kbd>{displayKey(k)}</kbd>
                      <button aria-label={tr('去掉 {key}', { key: displayKey(k) })} title={tr('去掉')} onClick={() => save({ ...map, [a.id]: keys.filter(x => x !== k) })}>
                        <IconX />
                      </button>
                    </span>
                  ))}
                  {!keys.length && rec !== a.id && <span className="key-none">{tr('未设置')}</span>}
                  <button className={`key-rec ${rec === a.id ? 'on' : ''}`} aria-label={tr('给“{name}”添加按键', { name: tr(a.name) })} onClick={() => setRec(rec === a.id ? null : a.id)}>
                    {rec === a.id ? tr('按下按键…') : <IconPlus />}
                  </button>
                </div>
              </div>
            )
          })}
        </Card>
      ))}
      <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
        <button
          className="btn"
          disabled={!changed}
          onClick={async () => {
            if (await askConfirm({ title: tr('恢复默认快捷键？'), message: tr('你改过的按键都会还原。'), okText: tr('恢复默认') })) save({})
          }}
        >
          {tr('恢复默认')}
        </button>
      </div>
    </>
  )
}
