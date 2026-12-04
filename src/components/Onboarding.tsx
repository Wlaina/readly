/**
 * 第一次启动时的引导：语言 → 界面外观 → 阅读偏好 → 云同步（可跳过）。
 * 每一步改的都是真正的设置，立刻生效（背后的界面会跟着变），之后都能在“设置”里再改。
 * 从旧版本升级上来的不会看到它；“关于”里可以重新打开。
 */
import { useEffect, useRef, useState } from 'react'
import { useStore } from '../lib/store'
import { ACCENTS, LIGHT_THEMES, DARK_THEMES, READER_THEMES, type ReaderThemeId } from '../lib/settings'
import { setAppTheme } from '../lib/hooks'
import { DAV_PRESETS } from '../lib/sync'
import { isTauri } from '../lib/storage'
import { tr } from '../lib/i18n'
import { Segmented, Stepper, Toggle } from './ui'
import { IconCheck } from './icons'

/** 切换语言会让整个界面重新挂载：当前走到第几步记在组件外面 */
let savedStep = 0
const STEPS = 4
const THEME_CHOICES: ReaderThemeId[] = [...LIGHT_THEMES.slice(0, 5), ...DARK_THEMES.slice(0, 2)]

export default function Onboarding() {
  const settings = useStore(s => s.settings)
  const sync = useStore(s => s.sync)
  const { updateSettings, updateSync } = useStore.getState()
  const [step, setStepState] = useState(savedStep)
  const [dir, setDir] = useState(1)
  const go = (n: number) => {
    stopLogin()
    setDir(n > step ? 1 : -1)
    setStepState((savedStep = Math.max(0, Math.min(STEPS - 1, n))))
  }
  type Method = 'onedrive' | (typeof DAV_PRESETS)[number]['id'] | 'custom'
  // 同步方式：一开始谁都不选，把所有方式列出来让用户挑（默认配置里的坚果云地址不算“选过”）。
  // 已经开着同步（从“关于”里重看引导）时，选中正在用的那种，并显示为已连接
  const [method, setMethod] = useState<Method | null>(() => {
    if (!sync.enabled) return null
    if (sync.provider === 'onedrive') return sync.odRefresh ? 'onedrive' : null
    if (!sync.url || !sync.username || !sync.password) return null
    return DAV_PRESETS.find(p => sync.url.replace(/\/+$/, '') === p.url.replace(/\/+$/, ''))?.id ?? 'custom'
  })
  const [linked, setLinked] = useState<boolean | null>(() => (method ? true : null))
  const [testing, setTesting] = useState(false)
  const [loggingIn, setLoggingIn] = useState(false)
  /** 每次切换方式、发起连接都加一：旧的连接/登录结果回来时已经过期，丢掉 */
  const req = useRef(0)
  const loggingRef = useRef(false)
  // 填的内容先放在草稿里：只有“连接并开启同步”成功或登录成功才写进同步设置，
  // 随手点点别的方式、改改输入框，不会动到已经在用的同步（从“关于”里重看引导时尤其要紧）
  const [draft, setDraft] = useState(() => ({ url: sync.url, username: sync.username, password: sync.password, odClientId: sync.odClientId ?? '' }))
  const filled = !!(draft.url && draft.username && draft.password)

  /** 正在浏览器里登录 OneDrive：取消它（切换方式、翻页、离开引导时） */
  const stopLogin = () => {
    req.current++
    setTesting(false)
    if (loggingRef.current) {
      loggingRef.current = false
      useStore.getState().cancelOneDriveLogin()
      setLoggingIn(false)
    }
  }
  useEffect(() => stopLogin, [])
  const edit = (patch: Partial<typeof draft>) => {
    req.current++
    setTesting(false)
    setDraft(d => ({ ...d, ...patch }))
    setLinked(null)
  }
  const pick = (m: Method) => {
    if (m === method) return
    stopLogin()
    setMethod(m)
    setLinked(null)
    if (m === 'onedrive') return
    const p = DAV_PRESETS.find(x => x.id === m)
    setDraft(d => ({ ...d, url: p ? p.url : m === 'custom' && !DAV_PRESETS.some(x => x.url === sync.url) ? sync.url : '' }))
  }
  const loginOD = async () => {
    const my = ++req.current
    loggingRef.current = true
    setLoggingIn(true)
    setLinked(null)
    // 成功时由 store 写入 OneDrive 设置并开启同步；失败、取消都不动原来的设置
    const ok = await useStore.getState().loginOneDrive(draft.odClientId)
    if (my !== req.current) return // 已经取消或换了方式
    loggingRef.current = false
    setLoggingIn(false)
    setLinked(ok)
  }

  const finish = () => {
    stopLogin()
    savedStep = 0
    updateSettings(s => ({ ...s, onboarded: true }))
  }
  const connect = async () => {
    const my = ++req.current
    setTesting(true)
    // 用草稿临时测一下，不动现有的同步设置；连上了（而且期间没换方式、没改内容）才写进去并开启
    const patch = { provider: 'webdav' as const, url: draft.url, username: draft.username, password: draft.password }
    const ok = await useStore.getState().testSync({ ...useStore.getState().sync, ...patch })
    if (my !== req.current) return
    setTesting(false)
    setLinked(ok)
    if (ok) {
      updateSync({ ...patch, enabled: true })
      useStore.getState().runSync()
    }
  }
  const r = settings.reading
  const b = settings.behavior

  return (
    <div className="onboarding" role="dialog" aria-modal="true" aria-label={tr('欢迎使用 Readly')}>
      <div className="onb-card glass">
        <div className="onb-dots" aria-hidden>
          {Array.from({ length: STEPS }, (_, i) => (
            <i key={i} className={i === step ? 'on' : i < step ? 'done' : ''} />
          ))}
        </div>

        <div className={`onb-step ${dir > 0 ? 'from-right' : 'from-left'}`} key={step}>
          {step === 0 && (
            <>
              <img className="onb-logo" src="/icon.png" alt="" draggable={false} />
              <h1 className="serif">{tr('欢迎使用 Readly')}</h1>
              <p className="onb-lead">{tr('一个安静的电子书阅读器。花半分钟按你的习惯设置一下，之后随时可以在“设置”里修改。')}</p>
              <div className="onb-field">
                <span>{tr('语言')} · Language</span>
                <Segmented
                  value={settings.lang ?? 'zh'}
                  options={[
                    ['zh', '中文'],
                    ['en', 'English'],
                  ]}
                  onChange={v => updateSettings(s => ({ ...s, lang: v }))}
                />
              </div>
            </>
          )}

          {step === 1 && (
            <>
              <h2 className="serif">{tr('界面外观')}</h2>
              <p className="onb-lead">{tr('书架、设置这些界面的样子。')}</p>
              <div className="onb-field">
                <span>{tr('深浅色')}</span>
                <Segmented
                  value={settings.appTheme}
                  options={[
                    ['system', tr('跟随系统')],
                    ['light', tr('浅色')],
                    ['dark', tr('深色')],
                  ]}
                  onChange={v => setAppTheme(v)}
                />
              </div>
              <div className="onb-field">
                <span>{tr('主题色')}</span>
                <div className="swatches">
                  {ACCENTS.map(a => (
                    <button
                      key={a.id}
                      className={`swatch ${settings.accent === a.id ? 'on' : ''}`}
                      style={{ background: a.color }}
                      aria-label={tr(a.name)}
                      title={tr(a.name)}
                      onClick={() => updateSettings(s => ({ ...s, accent: a.id }))}
                    />
                  ))}
                  {isTauri && (
                    <button className={`chip ${settings.accent === 'system' ? 'on' : ''}`} onClick={() => updateSettings(s => ({ ...s, accent: 'system' }))}>
                      <span>{tr('系统取色')}</span>
                    </button>
                  )}
                </div>
              </div>
              <div className="onb-field">
                <span>
                  {tr('书架分类')}
                  <small>{tr('把书分到自己建的分类里，书多的时候好找')}</small>
                </span>
                <Toggle on={!!settings.shelfCategories} onChange={v => updateSettings(s => ({ ...s, shelfCategories: v }))} />
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <h2 className="serif">{tr('阅读偏好')}</h2>
              <p className="onb-lead">{tr('看书时的样子。阅读页里点屏幕中间，也能随时调整。')}</p>
              <div className="onb-preview" style={{ background: READER_THEMES[r.theme]?.bg, color: READER_THEMES[r.theme]?.fg, fontSize: Math.min(r.fontSize, 24), lineHeight: r.lineHeight }}>
                {tr('好的排版让人忘记排版本身，只记得故事。')}
              </div>
              <div className="onb-field column">
                <span>{tr('阅读背景')}</span>
                <div className="theme-dots">
                  {THEME_CHOICES.map(id => {
                    const t = READER_THEMES[id]
                    return (
                      <button
                        key={id}
                        className={`theme-dot ${r.theme === id ? 'on' : ''}`}
                        onClick={() => updateSettings(s => ({ ...s, reading: { ...s.reading, theme: id, ...(t.dark ? { darkTheme: id } : { dayTheme: id }) } }))}
                      >
                        <i style={{ background: t.bg, color: t.fg }}>{tr('文')}</i>
                        {tr(t.name)}
                      </button>
                    )
                  })}
                </div>
              </div>
              <div className="onb-field">
                <span>{tr('字号')}</span>
                <Stepper value={r.fontSize} min={12} max={40} step={1} format={v => `${v}px`} onChange={v => updateSettings(s => ({ ...s, reading: { ...s.reading, fontSize: v } }))} />
              </div>
              <div className="onb-field">
                <span>{tr('翻页方式')}</span>
                <Segmented
                  value={b.flow}
                  options={[
                    ['paginated', tr('左右翻页')],
                    ['scrolled', tr('上下滚动')],
                  ]}
                  onChange={v => updateSettings(s => ({ ...s, behavior: { ...s.behavior, flow: v } }))}
                />
              </div>
            </>
          )}

          {step === 3 && (
            <>
              <h2 className="serif">{tr('云同步（可选）')}</h2>
              <p className="onb-lead">{tr('在手机和电脑之间同步书、进度和笔记。现在不想设置就直接跳过，以后在“同步”页里再开。')}</p>
              <div className="onb-field column">
                <span>{tr('同步方式')}</span>
                <div className="chips">
                  {isTauri && (
                    <button className={`chip ${method === 'onedrive' ? 'on' : ''}`} onClick={() => pick('onedrive')}>
                      <span>OneDrive</span>
                    </button>
                  )}
                  {DAV_PRESETS.map(p => (
                    <button key={p.id} className={`chip ${method === p.id ? 'on' : ''}`} onClick={() => pick(p.id)}>
                      <span>{tr(p.name)}</span>
                    </button>
                  ))}
                  <button className={`chip ${method === 'custom' ? 'on' : ''}`} onClick={() => pick('custom')}>
                    <span>{tr('其他 WebDAV')}</span>
                  </button>
                </div>
              </div>
              {method === 'onedrive' && (
                <>
                  <input
                    className="field mono"
                    value={draft.odClientId}
                    placeholder={tr('应用程序（客户端）ID')}
                    aria-label={tr('应用程序（客户端）ID')}
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={loggingIn}
                    onChange={e => edit({ odClientId: e.target.value.trim() })}
                  />
                  <small className="onb-hint">{tr('在 Azure「应用注册」里创建一个应用得到；重定向 URI 选“移动和桌面应用程序”，填 http://localhost。')}</small>
                  <div className="onb-sync-row">
                    {loggingIn ? (
                      <>
                        <button className="btn" onClick={stopLogin}>
                          {tr('取消登录')}
                        </button>
                        <small className="onb-hint">{tr('在浏览器里登录…')}</small>
                      </>
                    ) : (
                      <button className="btn" disabled={!draft.odClientId || linked === true} onClick={loginOD}>
                        {linked && <IconCheck style={{ color: 'var(--sage)' }} />}
                        {linked ? tr('已登录：{name}', { name: sync.odAccount || 'OneDrive' }) : linked === false ? tr('登录失败，重试') : tr('登录 OneDrive')}
                      </button>
                    )}
                    {linked === false && <small className="onb-err">{tr('请检查客户端 ID 和 Azure 里的重定向 URI')}</small>}
                  </div>
                </>
              )}
              {method && method !== 'onedrive' && (
                <>
                  {method === 'custom' && (
                    <input
                      className="field mono"
                      value={draft.url}
                      placeholder="https://…/dav/"
                      aria-label={tr('服务器地址')}
                      autoCapitalize="off"
                      spellCheck={false}
                      onChange={e => edit({ url: e.target.value.trim() })}
                    />
                  )}
                  <input
                    className="field"
                    value={draft.username}
                    placeholder={tr('账号')}
                    aria-label={tr('账号')}
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={e => edit({ username: e.target.value.trim() })}
                  />
                  <input
                    className="field"
                    type="password"
                    value={draft.password}
                    placeholder={tr('密码（应用密码）')}
                    aria-label={tr('密码（应用密码）')}
                    autoComplete="off"
                    onChange={e => edit({ password: e.target.value })}
                  />
                  <div className="onb-sync-row">
                    <button className="btn" disabled={!filled || testing || linked === true} onClick={connect}>
                      {linked && <IconCheck style={{ color: 'var(--sage)' }} />}
                      {testing ? tr('连接中…') : linked ? tr('已连接并开启同步') : linked === false ? tr('连接失败，重试') : tr('连接并开启同步')}
                    </button>
                    {linked === false && <small className="onb-err">{tr('请检查地址、账号和应用密码')}</small>}
                  </div>
                </>
              )}
            </>
          )}
        </div>

        <div className="onb-nav">
          {step > 0 ? (
            <button className="btn ghost" onClick={() => go(step - 1)}>
              {tr('上一步')}
            </button>
          ) : (
            <button className="btn ghost" onClick={finish}>
              {tr('跳过')}
            </button>
          )}
          {step < STEPS - 1 ? (
            <button className="btn primary" onClick={() => go(step + 1)}>
              {tr('下一步')}
            </button>
          ) : (
            <button className="btn primary" onClick={finish}>
              {linked ? tr('开始阅读') : tr('先不同步，开始阅读')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
