import { useRef } from 'react'
import { create } from 'zustand'
import { isProtected, protect, unprotect } from './secret'
import type { Annotation, BookRecord, Bookmark, Category, CustomFont, Progress } from './types'
import { DEFAULT_SETTINGS, mergeSettings, type Settings, type ShelfSort } from './settings'
import { DEFAULT_SYNC, SyncEngine, type SyncConfig, type SyncMemo } from './sync'
import { initNetwork, isMetered, onNetworkChange } from './net'
import { cancelOneDriveLogin, loginOneDrive, forgetOneDrive } from './onedrive'
import { isTauri, paths, readBytes, readJSON, removeFile, writeBytes, writeJSON, writesSettled } from './storage'
import { openBook, parseImport } from './book'
import { endTask, runTask, startTask, updateTask, useTasks } from './tasks'
import { restoreEpubCover, setEpubCover, setEpubMetadata } from './epubedit'
import { invalidateCover, loadCover } from './covers'
import { backgroundPut, createFolderFile, deleteFolderFile, isWindowsApp, bringToFront, openUrl, writeFolderFile } from './native'
import { registerCustomFont, unregisterCustomFont } from './fonts'
import { dayKey, deviceClass, getDevice, initDevice } from './device'
import { hashBytes } from './book'
import {
  entryKey,
  entryName,
  foldersSupported,
  keyRel,
  listFolder,
  pickFolder,
  readFolderEntry,
  releaseFolder,
  safeFileName,
  type FolderDeleteMode,
  type WatchedFolder,
} from './folders'
import { tr } from './i18n'
import { isEn } from './i18n'

export type SyncStatus = 'idle' | 'syncing' | 'ok' | 'error'

interface SyncState extends SyncMemo {
  lastSyncAt?: number
}

/** 同步时先不传、等着的书籍文件 */
export interface HeldFiles {
  /** ask：第一次要下很多本，先问；saver：省流模式；demand：设成了点开再下 */
  reason: 'ask' | 'saver' | 'demand'
  down: number
  downBytes: number
  up: number
  upBytes: number
}

/** 一次要下这么多（本数或大小）才先问一声；零星几本直接下 */
const ASK_COUNT = 3
const ASK_BYTES = 20 * 1048576

/** 省流模式现在是不是在起作用（只有手机有这个模式） */
export function saverActive(cfg: SyncConfig = useStore.getState().sync): boolean {
  if (deviceClass !== 'mobile') return false
  const mode = cfg.dataSaver ?? 'auto'
  return mode === 'on' || (mode === 'auto' && isMetered())
}

export interface ImportOptions {
  /** 仅本机阅读，不上传云端 */
  localOnly?: boolean
  silent?: boolean
  /** 不为单本失败弹提示（由调用方汇总） */
  quietErrors?: boolean
}

export interface RemoveOptions {
  /** 这些书（hash）在书籍文件夹里的原文件也一并删除（仅电脑端、有 Windows 路径的文件夹） */
  folderFiles?: string[]
}

export interface RemoveResult {
  /** 删掉的书籍文件夹文件数 */
  filesDeleted: number
  /** 删除失败的文件数 */
  filesFailed: number
}

/**
 * 这本书来自哪个可删除原文件的书籍文件夹（电脑端、有 Windows 路径），以及该文件夹的删除方式。
 * 不适用时返回 null。
 */
export function folderFileOf(rec: BookRecord, folders: WatchedFolder[]): { folder: WatchedFolder; mode: FolderDeleteMode } | null {
  if (!isWindowsApp || !rec.folderRef) return null
  const folder = folders.find(f => f.id === rec.folderRef!.folderId)
  if (!folder?.path) return null
  return { folder, mode: folder.deleteFiles ?? 'ask' }
}

interface State {
  ready: boolean
  library: BookRecord[]
  settings: Settings
  sync: SyncConfig
  syncStatus: SyncStatus
  syncMessage: string
  syncLog: string[]
  /** 省流模式或“先问再下”拦下来的书籍文件；没有时为 null */
  held: HeldFiles | null
  lastSyncAt?: number
  customFonts: CustomFont[]
  toast: string | null
  /** 正在阅读的书 */
  reading: string | null
  /** 书籍文件夹（仅本机） */
  folders: WatchedFolder[]
  folderScanning: boolean
  /** 书架分类（含已删除的标记，显示时用 liveCategories 过滤） */
  categories: Category[]

  init: () => Promise<void>
  addCategory: (name: string) => string
  renameCategory: (id: string, name: string) => void
  removeCategory: (id: string) => void
  /** 把分类往前（-1）或往后（1）挪一位 */
  moveCategory: (id: string, dir: -1 | 1) => void
  /** 把这些书加入 / 移出某个分类 */
  setBooksCategory: (hashes: string[], catId: string, on: boolean) => void
  /**
   * 离开应用（切后台、关窗口）时调用：立刻保存进度并上传本机阅读记录。
   * 安卓上交给原生线程上传（网页随时可能被系统暂停）；返回的 Promise 在上传结束或超时后完成。
   */
  pushOnLeave: (timeoutMs?: number) => Promise<void>
  addFolder: () => Promise<void>
  removeFolder: (id: string) => void
  /** 电脑端：把书架上的其他书（手机上传、云端同步下来的）也存进这个文件夹；同时只能开一个 */
  setFolderCollect: (id: string, on: boolean) => Promise<void>
  /** 把还没有文件夹归属的书存进“收集”文件夹 */
  collectToFolder: () => Promise<void>
  scanFolders: (manual?: boolean) => Promise<void>
  /** 电脑端：移除书时如何处理这个文件夹里的原文件 */
  setFolderDeleteMode: (id: string, mode: FolderDeleteMode) => void
  /** 重新导入文件夹里不在书架上的书（之前在书架上移除、但保留了文件的书；已删除的记录会被恢复） */
  reimportFolder: (id: string) => Promise<void>
  importFiles: (files: File[], opts?: ImportOptions) => Promise<BookRecord[]>
  removeBook: (hash: string, opts?: RemoveOptions) => Promise<RemoveResult>
  removeBooks: (hashes: string[], opts?: RemoveOptions) => Promise<RemoveResult>
  setLocalOnly: (hash: string, localOnly: boolean) => Promise<void>
  saveProgress: (hash: string, p: Progress) => void
  addBookmark: (hash: string, bm: Omit<Bookmark, 'id' | 'createdAt' | 'updatedAt'>) => void
  removeBookmark: (hash: string, id: string) => void
  /** 新增或修改高亮/笔记（传入 id 时为修改） */
  saveAnnotation: (hash: string, a: Omit<Annotation, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }) => string
  removeAnnotation: (hash: string, id: string) => void
  /** 累加本机在这本书上的阅读时长 */
  addReadingTime: (hash: string, ms: number) => void
  /** 清除这些书的阅读统计（所有设备同步清除） */
  clearStats: (hashes: string[]) => void
  /** 编辑书籍信息：更新书架、写入 EPUB 文件、写回书籍文件夹、上传云端 */
  editBook: (hash: string, meta: { title: string; author: string }) => Promise<void>
  /**
   * 更换 EPUB 的封面（img 为 null 时恢复原封面）：改书籍文件本身（原封面备份在文件里），
   * 写回书籍文件夹、上传云端，其他设备同步后也跟着换。成功返回 true
   */
  setBookCover: (hash: string, img: { bytes: Uint8Array; type: string } | null) => Promise<boolean>
  /** 书籍文件被外部修改：用新文件更新这本书（保留进度、书签、统计） */
  updateBookFile: (hash: string, bytes: Uint8Array, fileName: string, folderRef?: BookRecord['folderRef']) => Promise<void>
  /** 在线阅读：建一条隐藏的书架记录（已存在则不动），之后用 openReader 打开 */
  putOnlineRecord: (rec: BookRecord) => void
  /** 在线书架：加入 / 移出（记在这本书的隐藏记录上，随书架同步；没有记录就新建） */
  setOnlineShelfRecord: (base: BookRecord, shelved: boolean) => void
  /** 书库：记下这本书来自哪个书源、下载了哪些卷（随书架同步） */
  setBookSource: (hash: string, source: BookRecord['source']) => void
  /**
   * 书里插入了新内容（追更补到中间的卷）：阅读顺序里第 i 项挪到了 remap[i]，
   * 按它改写进度、书签、笔记的位置（随同步到其他设备）
   */
  remapBookPositions: (hash: string, remap: number[]) => void
  /** 电脑端：书来自书籍文件夹时，把新的文件内容写回文件夹里的原文件（追更后用） */
  writeBookToFolder: (hash: string, bytes: Uint8Array) => Promise<void>
  updateSettings: (fn: (s: Settings) => Settings) => void
  updateSync: (patch: Partial<SyncConfig>) => void
  /** 测试连接；cfg：用这份临时配置测（不改现有的同步设置） */
  testSync: (cfg?: SyncConfig) => Promise<boolean>
  /** 登录 OneDrive（打开浏览器，等你登录完回来），成功后改用 OneDrive 同步 */
  /** true 成功，false 失败，null 被取消（或被新的登录取代） */
  loginOneDrive: (clientId: string) => Promise<boolean | null>
  cancelOneDriveLogin: () => void
  /** 退出 OneDrive 登录（本机的书和记录都不动） */
  logoutOneDrive: () => void
  runSync: () => Promise<void>
  /** 拦下来的书怎么办：现在全部传 / 等 Wi-Fi / 以后点开哪本下哪本 */
  decideFiles: (choice: 'now' | 'wifi' | 'demand') => void
  /** 快速同步：pull 拉取其他设备进度，push 上传本机记录，both 两者都做 */
  syncQuick: (mode: 'pull' | 'push' | 'both', timeoutMs?: number) => Promise<void>
  loadBookFile: (rec: BookRecord) => Promise<Uint8Array>
  importFont: (file: File) => Promise<void>
  removeFont: (id: string) => Promise<void>
  openReader: (hash: string | null) => void
  showToast: (msg: string) => void
}

/* 写盘防抖：翻页时只改内存，空闲再落盘 */
const debounced = <T extends unknown[]>(fn: (...a: T) => void, ms: number) => {
  let t: ReturnType<typeof setTimeout> | undefined
  return (...a: T) => {
    clearTimeout(t)
    t = setTimeout(() => fn(...a), ms)
  }
}

let syncState: SyncState = { etags: {}, scanned: {} }
let syncing: Promise<void> | null = null
/** 同步进行中又有人要求同步 */
let syncAgain = false
/** 这一轮同步里被拦下来的书籍文件 */
let held: HeldFiles | null = null
/** 用户点了“现在下载”：这一轮不管省流，全部传 */
let filesPass = false
const hold = (reason: HeldFiles['reason'], down: number[], up: number[] = []) => {
  const sum = (l: number[]) => l.reduce((a, b) => a + b, 0)
  if (!down.length && !up.length) return
  held = {
    // “先问”优先显示
    reason: held?.reason === 'ask' ? 'ask' : reason,
    down: (held?.down ?? 0) + down.length,
    downBytes: (held?.downBytes ?? 0) + sum(down),
    up: (held?.up ?? 0) + up.length,
    upBytes: (held?.upBytes ?? 0) + sum(up),
  }
}
/** 手机上还没选过要不要自动下载、而这次又要下很多：先问 */
const mustAsk = (cfg: SyncConfig, sizes: number[]) =>
  deviceClass === 'mobile' && cfg.autoDownload === undefined && (sizes.length >= ASK_COUNT || sizes.reduce((a, b) => a + b, 0) >= ASK_BYTES)
let toastTimer: ReturnType<typeof setTimeout> | undefined
let autoTimer: ReturnType<typeof setInterval> | undefined
let folderScan: Promise<void> | null = null
let collecting: Promise<void> | null = null
/** 当前解析器也无法导入的文件标记；解析器升级时改这个值，失败的书会自动重试一次 */
const SKIP_MARK = 'skip:v2'
/** 阅读期间推迟了重活，退出阅读后补做 */
let deferredHeavy = false
/** 正在进行的全量同步任务 */
let currentSyncTask: string | null = null
let lastFolderScan = 0
/** OneDrive 登录的代数：取消或重新发起后，旧的那次结果作废 */
let odLoginGen = 0
/** 电脑上 OneDrive 客户端同步的本地文件夹（例如 D:\OneDrive）；OneDrive 同步时，这里面的书直接用 OneDrive 上的那份 */
let oneDriveRoot: string | null = null

/**
 * 离开阅读页（退出书籍、切后台、关窗口）之前要立刻做完的事：阅读器在这里登记“保存当前进度、结算阅读时长”。
 * 这样书架在阅读器开始退场的那一刻就已经是最新进度。
 */
export const beforeLeave = new Set<() => void>()
const runBeforeLeave = () => {
  for (const fn of [...beforeLeave]) {
    try {
      fn()
    } catch (e) {
      console.warn('保存阅读进度失败', e)
    }
  }
}

/**
 * 记住“正在读哪本书”：安卓随时可能在后台把应用整个回收，回来时是一次重新启动。
 * 如果离开还没多久，启动时就直接回到那本书，而不是把你丢回书架。
 */
const SESSION_KEY = 'readly.session'
function markSession(hash: string | null) {
  try {
    if (hash) localStorage.setItem(SESSION_KEY, JSON.stringify({ hash, t: Date.now() }))
    else localStorage.removeItem(SESSION_KEY)
  } catch {
    /* 存储不可用就算了 */
  }
}
/** 上次是不是在阅读途中被中断的（30 分钟以内）：是的话返回那本书 */
export function interruptedBook(): string | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (!raw) return null
    const s = JSON.parse(raw) as { hash?: string; t?: number }
    return s.hash && Date.now() - (s.t ?? 0) < 30 * 60_000 ? s.hash : null
  } catch {
    return null
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

/**
 * 书架上已删除的书（包括在其他设备上删的，同步过来只有删除标记）：删掉本机还留着的书籍文件和封面。
 * 记录本身留着（删除标记要同步给其他设备）；重新导入同一本书时会恢复进度、书签
 */
const purged = new Set<string>()
async function purgeDeletedFiles() {
  const { library } = useStore.getState()
  for (const b of library) {
    // 每本只清一次：以前每次同步完都把删过的书挨个再删一遍文件
    if (!b.deletedAt) purged.delete(b.hash)
    if (!b.deletedAt || purged.has(b.hash)) continue
    purged.add(b.hash)
    await removeFile(paths.book(b.hash, b.format)).catch(() => {})
    await removeFile(paths.cover(b.hash)).catch(() => {})
    invalidateCover(b.hash)
  }
}

export const useStore = create<State>((set, get) => {
  /** 还没落盘的文件：离开应用时只写这些，没变的不白写一遍 */
  const dirty = new Map<string, () => Promise<unknown>>()
  const persister = (path: string, write: () => Promise<unknown>, ms: number) => {
    const flush = debounced(() => {
      const job = dirty.get(path)
      dirty.delete(path)
      job?.().catch(e => console.warn('保存失败', path, e))
    }, ms)
    return () => {
      dirty.set(path, write)
      flush()
    }
  }
  const saveNow = async () => {
    const jobs = [...dirty.values()]
    dirty.clear()
    await Promise.allSettled(jobs.map(j => j()))
    await writesSettled()
  }
  const persistLibrary = persister(paths.library, () => writeJSON(paths.library, get().library), 2500)
  const persistCategories = persister(paths.categories, () => writeJSON(paths.categories, get().categories), 300)
  const setCategories = (categories: Category[]) => {
    set({ categories })
    persistCategories()
  }
  const persistSettings = persister(paths.settings, () => writeJSON(paths.settings, get().settings), 500)
  const persistFolders = persister(paths.folders, () => writeJSON(paths.folders, get().folders), 300)
  // 写盘时把 WebDAV 密码加密（见 lib/secret.ts）；内存里仍是明文
  const persistSync = persister(
    paths.sync,
    async () => {
      const config = get().sync
      const password = await protect(config.password)
      const odRefresh = config.odRefresh ? await protect(config.odRefresh) : config.odRefresh
      // 加密要等一会儿，期间又改过：那一次会自己再存，不能用这份旧的盖掉
      if (get().sync !== config) return
      await writeJSON(paths.sync, { config: { ...config, password, odRefresh }, state: syncState })
    },
    300,
  )

  /** 从 EPUB 文件里提取封面并保存；没有封面的书也做个标记，不再反复尝试 */
  const extractCover = async (hash: string, format: string, bytes: Uint8Array) => {
    if (format !== 'epub') return
    try {
      const book = await openBook('epub', bytes, `${hash}.epub`)
      const blob: Blob | null = await Promise.resolve(book.getCover?.()).catch(() => null)
      book.destroy?.()
      if (blob) {
        await writeBytes(paths.cover(hash), new Uint8Array(await blob.arrayBuffer()))
        invalidateCover(hash)
      }
      patchBook(hash, b => ({ ...b, hasCover: !!blob || b.hasCover, coverChecked: true, coverRev: blob ? Date.now() : b.coverRev }))
    } catch (e) {
      console.warn('提取封面失败', hash, e)
      patchBook(hash, b => ({ ...b, coverChecked: true }))
    }
  }

  const backfillCovers = async () => {
    const todo = get().library.filter(b => b.format === 'epub' && b.hasFile && !b.hasCover && !b.coverChecked && !b.deletedAt)
    for (const b of todo) {
      // 阅读时不做，等退出阅读
      while (get().reading) await new Promise(r => setTimeout(r, 3000))
      const bytes = await readBytes(paths.book(b.hash, b.format))
      if (bytes) await extractCover(b.hash, b.format, bytes)
      await new Promise(r => setTimeout(r, 150)) // 让出主线程
    }
  }

  /**
   * 把书籍文件写回它来自的书籍文件夹（仅电脑端，有 Windows 路径的文件夹）。
   * 写完记下新文件的“路径|大小|时间”，下次扫描就知道这是自己写的，不会当成外部修改。
   */
  const writeBackToFolder = async (rec: BookRecord, bytes: Uint8Array) => {
    const ref = rec.folderRef
    const folder = ref && get().folders.find(f => f.id === ref.folderId)
    if (!ref || !folder?.path || !isWindowsApp) return false
    const entry = await writeFolderFile(folder.path, ref.rel, bytes)
    set({
      folders: get().folders.map(f =>
        f.id === folder.id
          ? { ...f, known: { ...f.known, [entryKey(entry)]: rec.hash }, paths: { ...f.paths, [ref.rel]: rec.hash } }
          : f,
      ),
    })
    persistFolders()
    return true
  }

  const putBooks = (books: BookRecord[]) => {
    const map = new Map(get().library.map(b => [b.hash, b]))
    for (const b of books) map.set(b.hash, b)
    set({ library: [...map.values()] })
    persistLibrary()
  }

  const patchBook = (hash: string, fn: (b: BookRecord) => BookRecord) => {
    set({ library: get().library.map(b => (b.hash === hash ? fn(b) : b)) })
    persistLibrary()
  }

  const log = (msg: string) => {
    set({ syncMessage: msg, syncLog: [...get().syncLog.slice(-60), `${new Date().toLocaleTimeString()}  ${msg}`] })
    // 同步进行中：当前步骤显示在任务上
    if (currentSyncTask) updateTask(currentSyncTask, { detail: msg })
  }

  /** 保存解析好的书：写文件、写封面、更新书架 */
  const storeParsed = async (parsed: Awaited<ReturnType<typeof parseImport>>, extra: Partial<BookRecord>) => {
    const { rec, bytes, cover } = parsed
    await writeBytes(paths.book(rec.hash, rec.format), bytes)
    if (cover) {
      await writeBytes(paths.cover(rec.hash), new Uint8Array(await cover.arrayBuffer()))
      invalidateCover(rec.hash)
    }
    // 写文件要花时间：写完再取最新的记录，免得把这期间同步来的进度盖回去
    const exist = get().library.find(b => b.hash === rec.hash)
    const now = Date.now()
    const next: BookRecord = exist
      ? {
          ...exist,
          hasFile: true,
          hasCover: exist.hasCover || !!cover,
          ...(exist.deletedAt ? { deletedAt: undefined, metaUpdatedAt: now, updatedAt: now } : {}),
          ...extra,
        }
      : { ...rec, ...extra }
    putBooks([next])
    return next
  }

  const engine = (cfg: SyncConfig = get().sync) =>
    new SyncEngine(
      cfg,
      {
        getLibrary: () => get().library,
        saveBooks: putBooks,
        readBookFile: rec => readBytes(paths.book(rec.hash, rec.format)),
        writeBookFile: async (rec, bytes) => {
          await writeBytes(paths.book(rec.hash, rec.format), bytes)
          // 从云端下载下来的书：顺手提取封面
          extractCover(rec.hash, rec.format, bytes)
          // 其他设备修改过的书：也写回本机书籍文件夹里的原文件，OneDrive 等会继续同步出去
          const cur = get().library.find(b => b.hash === rec.hash)
          if (cur?.folderRef && (cur.fileRev ?? 0) > (cur.fileRevLocal ?? 0))
            await writeBackToFolder(cur, bytes).catch(e => console.warn('写回书籍文件夹失败', e))
        },
        localBookPath: rec => (isTauri ? paths.book(rec.hash, rec.format) : null),
        saveOneDriveToken: t => {
          // 已经退出登录了：不能把令牌存回去
          if (!get().sync.odRefresh) return
          set({ sync: { ...get().sync, odRefresh: t } })
          persistSync()
        },
        cloudFolderFile: rec => {
          const hit = oneDriveRoot ? folderFileOf(rec, get().folders) : null
          if (!hit || !rec.folderRef) return null
          const abs = `${hit.folder.path!.replace(/[\\/]+$/, '')}\\${rec.folderRef.rel.replace(/\//g, '\\')}`
          const root = oneDriveRoot!.replace(/[\\/]+$/, '')
          if (!abs.toLowerCase().startsWith(root.toLowerCase() + '\\')) return null
          return { cloudPath: '/' + abs.slice(root.length + 1).replace(/\\/g, '/'), abs }
        },
        bookQuickXor: async rec => (await import('@tauri-apps/api/core')).invoke<string>('book_quickxor', { file: paths.book(rec.hash, rec.format) }),
        fileQuickXor: async abs => (await import('@tauri-apps/api/core')).invoke<string>('file_quickxor', { path: abs }),
        adoptFolderFile: async rec => {
          const hit = folderFileOf(rec, get().folders)
          if (!hit || !rec.folderRef) return false
          const bytes = await readFolderEntry(hit.folder, { rel: rec.folderRef.rel, size: 0, mtime: 0 })
          await get().updateBookFile(rec.hash, bytes, entryName({ rel: rec.folderRef.rel, size: 0, mtime: 0 }), rec.folderRef)
          const now = get().library.find(b => b.hash === rec.hash)
          return !!now && (now.fileRevLocal ?? 0) >= (rec.fileRev ?? 0)
        },
        bookFileWritten: async rec => {
          // 原生层下载好的书：读出来提取封面、写回书籍文件夹（读文件不会卡界面，写才会）
          const cur = get().library.find(b => b.hash === rec.hash)
          const needFolder = !!cur?.folderRef && (cur.fileRev ?? 0) > (cur.fileRevLocal ?? 0)
          if (rec.format !== 'epub' && !needFolder) return
          const bytes = await readBytes(paths.book(rec.hash, rec.format))
          if (!bytes) return
          if (rec.format === 'epub') void extractCover(rec.hash, rec.format, bytes)
          if (cur && needFolder) await writeBackToFolder(cur, bytes).catch(e => console.warn('写回书籍文件夹失败', e))
        },
        importRemoteFile: async (name, bytes, remotePath) => {
          try {
            const parsed = await parseImport(new File([bytes as BlobPart], name))
            return await storeParsed(parsed, { remotePath })
          } catch (e) {
            log(tr('导入《{name}》失败：{e}', { name, e: e instanceof Error ? e.message : String(e) }))
            return null
          }
        },
        getSettings: () => get().settings,
        applySettings: s => {
          // 引导是否看过、墨水屏模式只属于这台设备，不被云端设置覆盖
          const own = get().settings
          set({ settings: { ...mergeSettings(s), onboarded: own.onboarded, eink: own.eink } })
          persistSettings()
        },
        getCategories: () => get().categories,
        saveCategories: setCategories,
        planTransfer: (up, down) => {
          if (filesPass) return { up, down }
          const cfg = get().sync
          const size = (b: BookRecord) => b.size || 0
          const fresh = down.filter(b => !b.hasFile)
          const newer = down.filter(b => b.hasFile)
          const saver = saverActive(cfg)
          if (mustAsk(cfg, fresh.map(size))) {
            hold('ask', fresh.map(size))
            if (saver) hold('saver', newer.map(size), up.map(size))
            return saver ? { up: [], down: [] } : { up, down: newer }
          }
          if (saver) {
            hold('saver', (cfg.autoDownload === false ? newer : down).map(size), up.map(size))
            return { up: [], down: [] }
          }
          if (cfg.autoDownload === false) {
            hold('demand', fresh.map(size))
            return { up, down: newer }
          }
          return { up, down }
        },
        allowImport: sizes => {
          if (filesPass) return true
          if (mustAsk(get().sync, sizes)) return hold('ask', sizes), false
          if (saverActive()) return hold('saver', sizes), false
          return true
        },
        canTransfer: () => filesPass || !saverActive(),
        log,
      },
      syncState,
    )

  const canSync = () => {
    const s = get().sync
    if (s.provider === 'onedrive') return s.enabled && !!s.odClientId && !!s.odRefresh
    return s.enabled && !!s.url && !!s.username && !!s.password
  }

  const scheduleAuto = () => {
    clearInterval(autoTimer)
    const min = get().sync.interval
    // 在后台（手机切走、电脑最小化）时不跑：回到前台超过一分钟会立刻同步一次
    if (canSync() && min > 0)
      autoTimer = setInterval(() => {
        if (document.hidden) return
        // 省流时定时同步放慢到半小时一次；打开书、合上书、切回应用时照常同步
        if (saverActive() && Date.now() - (get().lastSyncAt ?? 0) < 30 * 60_000) return
        get().runSync()
      }, min * 60_000)
    watchOneDrive()
  }

  /**
   * 电脑上用 OneDrive 同步时：OneDrive 客户端会把其他设备的记录下载到本机的 OneDrive\Readly\devices。
   * 每 20 秒看一眼那里有没有变，变了就马上同步，不用等定时同步（手机上改的东西一两分钟内就到电脑）
   */
  let watchTimer: ReturnType<typeof setInterval> | undefined
  let watchedAt = 0
  const watchOneDrive = () => {
    clearInterval(watchTimer)
    const s = get().sync
    if (!oneDriveRoot || s.provider !== 'onedrive' || !canSync()) return
    const dir = `${oneDriveRoot.replace(/[\\/]+$/, '')}\\${s.root.split('/').filter(Boolean).join('\\')}\\devices`
    watchedAt = 0
    watchTimer = setInterval(async () => {
      if (get().reading || syncing || document.hidden) return
      const t = await import('@tauri-apps/api/core')
        .then(m => m.invoke<number>('dir_mtime', { path: dir }))
        .catch(() => 0)
      if (!t) return
      if (watchedAt && t > watchedAt) get().runSync()
      watchedAt = t
    }, 20_000)
  }

  return {
    ready: false,
    library: [],
    settings: DEFAULT_SETTINGS,
    sync: DEFAULT_SYNC,
    syncStatus: 'idle',
    syncMessage: '',
    syncLog: [],
    held: null,
    customFonts: [],
    toast: null,
    reading: null,
    folders: [],
    folderScanning: false,
    categories: [],

    async init() {
      const [library, settings, syncFile, fonts, folders, categories] = await Promise.all([
        initDevice().then(() => readJSON<BookRecord[]>(paths.library, [])),
        readJSON<Partial<Settings> | null>(paths.settings, null),
        readJSON<{ config?: SyncConfig; state?: SyncState }>(paths.sync, {}),
        readJSON<CustomFont[]>(paths.fonts, []),
        readJSON<WatchedFolder[]>(paths.folders, []),
        readJSON<Category[]>(paths.categories, []),
      ])
      set({ folders, categories: Array.isArray(categories) ? categories : [] })
      syncState = { etags: {}, scanned: {}, ...syncFile.state }
      const storedPassword = syncFile.config?.password ?? ''
      const password = await unprotect(storedPassword)
      const odRefresh = syncFile.config?.odRefresh ? await unprotect(syncFile.config.odRefresh) : undefined
      if (isWindowsApp) oneDriveRoot = await import('@tauri-apps/api/core').then(m => m.invoke<string | null>('onedrive_root')).catch(() => null)
      // 冷启动：先把第一屏的封面准备好再显示书架（最多等 0.5 秒），书架出来时不再先是一排灰块、再一张张跳出封面
      if (settings) {
        const first = visibleBooks(library, mergeSettings(settings).shelfSort).filter(b => b.hasCover)
        const jobs = [...first.slice(0, 3).map(b => loadCover(b.hash, 'large')), ...first.slice(0, 12).map(b => loadCover(b.hash, 'thumb'))]
        await Promise.race([Promise.allSettled(jobs), new Promise(r => setTimeout(r, 500))])
      }
      set({
        ready: true,
        library,
        // 没有设置文件 = 第一次启动：显示引导页
        settings: settings ? mergeSettings(settings) : { ...mergeSettings(null), onboarded: false },
        sync: { ...DEFAULT_SYNC, ...syncFile.config, password, ...(syncFile.config?.odRefresh !== undefined ? { odRefresh } : {}) },
        lastSyncAt: syncState.lastSyncAt,
        customFonts: fonts,
      })
      // 在其他设备上删掉的书：同步只带来删除标记，本机的书籍文件和封面还留着，启动后顺手清掉
      setTimeout(() => void purgeDeletedFiles(), 3000)
      // 旧版本留下的明文密码：立刻换成加密存放；解不开时（换了账户/重装）提示重新输入
      if ((storedPassword && !isProtected(storedPassword)) || (syncFile.config?.odRefresh && !isProtected(syncFile.config.odRefresh))) persistSync()
      else if (storedPassword && !password) setTimeout(() => get().showToast(tr('需要重新输入 WebDAV 密码')), 1500)
      // 以前同步下来却没有封面的书：后台慢慢补上
      setTimeout(backfillCovers, 4000)
      // 字体异步注册，不阻塞首屏
      for (const f of fonts) readBytes(paths.font(f.id, f.ext)).then(bytes => bytes && registerCustomFont(f, bytes))
      initNetwork()
      // 连上 Wi-Fi 了：把省流时攒着的书传掉
      onNetworkChange(metered => {
        if (!metered && get().held?.reason === 'saver') get().runSync()
      })
      if (canSync()) setTimeout(() => get().runSync(), 1200)
      scheduleAuto()
      // 书籍文件夹：启动后扫一次，之后每 2 分钟扫一次（阅读时不打扰）
      if (folders.length) setTimeout(() => get().scanFolders(), 2500)
      setInterval(() => !get().reading && !document.hidden && get().scanFolders(), 120_000)
      // 切回应用时同步（手机从后台回来、电脑切换窗口）
      let lastVisible = Date.now()
      document.addEventListener('visibilitychange', () => {
        // 切到后台时的落盘与上传由 App 统一调用 pushOnLeave（不在这里再写一遍，避免两处同时写同一个文件）
        if (document.visibilityState === 'hidden') return
        if (Date.now() - lastVisible > 60_000) get().runSync()
        if (Date.now() - lastFolderScan > 30_000 && !get().reading) get().scanFolders()
        lastVisible = Date.now()
      })
    },

    addCategory(name) {
      const clean = name.trim().slice(0, 40)
      const live = get().categories.filter(c => !c.deleted)
      const same = live.find(c => c.name === clean)
      if (!clean || same) return same?.id ?? ''
      const cat: Category = { id: newId(), name: clean, order: Math.max(0, ...live.map(c => c.order)) + 1, updatedAt: Date.now() }
      setCategories([...get().categories, cat])
      get().syncQuick('push')
      return cat.id
    },

    renameCategory(id, name) {
      const clean = name.trim().slice(0, 40)
      if (!clean) return
      setCategories(get().categories.map(c => (c.id === id ? { ...c, name: clean, updatedAt: Date.now() } : c)))
      get().syncQuick('push')
    },

    removeCategory(id) {
      // 只留下删除标记；书上残留的分类 id 在显示时会被忽略
      setCategories(get().categories.map(c => (c.id === id ? { ...c, deleted: true, updatedAt: Date.now() } : c)))
      get().syncQuick('push')
    },

    moveCategory(id, dir) {
      const live = get()
        .categories.filter(c => !c.deleted)
        .sort((a, b) => a.order - b.order)
      const i = live.findIndex(c => c.id === id)
      const j = i + dir
      if (i < 0 || j < 0 || j >= live.length) return
      ;[live[i], live[j]] = [live[j], live[i]]
      const now = Date.now()
      const order = new Map(live.map((c, k) => [c.id, k + 1]))
      setCategories(get().categories.map(c => (order.has(c.id) && order.get(c.id) !== c.order ? { ...c, order: order.get(c.id)!, updatedAt: now } : c)))
      get().syncQuick('push')
    },

    setBooksCategory(hashes, catId, on) {
      const pick = new Set(hashes)
      const now = Date.now()
      set({
        library: get().library.map(b => {
          if (!pick.has(b.hash)) return b
          const cur = b.categories ?? []
          if (cur.includes(catId) === on) return b
          return { ...b, categories: on ? [...cur, catId] : cur.filter(x => x !== catId), catsAt: now, updatedAt: now }
        }),
      })
      persistLibrary()
      get().syncQuick('push')
    },

    async pushOnLeave(timeoutMs = 0) {
      runBeforeLeave()
      markSession(get().reading)
      // 立刻落盘：手机上应用随时可能被系统回收，电脑上窗口马上就要关
      const saved = saveNow()
      if (canSync()) {
        // 安卓：把内容交给原生线程去传，网页被暂停也不影响
        const up = engine().ownUpload()
        if (up && backgroundPut(up.url, up.auth, up.text)) return void (await saved)
        await Promise.all([saved, get().syncQuick('push', timeoutMs)])
      } else await saved
    },

    async addFolder() {
      if (!foldersSupported) return
      const picked = await pickFolder().catch(e => {
        get().showToast(tr('无法选择文件夹：{e}', { e: String(e) }))
        return null
      })
      if (!picked) return
      if (get().folders.some(f => (f.path && f.path === picked.path) || (f.uri && f.uri === picked.uri)))
        return get().showToast(tr('这个文件夹已经在同步了'))
      const folder: WatchedFolder = { id: Date.now().toString(36), ...picked, known: {} }
      set({ folders: [...get().folders, folder] })
      persistFolders()
      get().showToast(tr('已添加文件夹「{name}」，正在导入里面的书…', { name: folder.name }))
      await get().scanFolders(true)
    },

    removeFolder(id) {
      const f = get().folders.find(x => x.id === id)
      if (f) releaseFolder(f)
      set({ folders: get().folders.filter(x => x.id !== id) })
      persistFolders()
    },

    async setFolderCollect(id, on) {
      set({
        folders: get().folders.map(f =>
          // 同时只能有一个收集文件夹；第一次开启时记下已有的书都还没存过
          f.id === id ? { ...f, collect: on, exported: f.exported ?? [] } : on ? { ...f, collect: false } : f,
        ),
      })
      persistFolders()
      if (on) await get().collectToFolder()
    },

    async collectToFolder() {
      // 阅读时不做，退出阅读后的同步 / 扫描会再触发
      if (!isWindowsApp || get().reading) return
      if (collecting) return collecting
      collecting = (async () => {
        // 等扫描结束，避免和扫描同时处理同一个文件
        if (folderScan) await folderScan
        const target = get().folders.find(f => f.collect && f.path)
        if (!target) return
        const done = new Set(target.exported ?? [])
        const todo = get().library.filter(b => !b.deletedAt && !b.localOnly && !b.online && b.hasFile && !b.folderRef && !done.has(b.hash))
        if (!todo.length) return
        const known = { ...target.known }
        const pathMap = { ...target.paths }
        let added = 0
        let failed = 0
        const tid = startTask('scan', tr('存入书籍文件夹「{name}」', { name: target.name }), { total: todo.length, loaded: 0, unit: 'items' })
        for (const [i, b] of todo.entries()) {
          updateTask(tid, { loaded: i, detail: b.title })
          try {
            const bytes = await readBytes(paths.book(b.hash, b.format))
            if (!bytes) continue
            const entry = await createFolderFile(target.path!, safeFileName(b.title, b.format), bytes)
            known[entryKey(entry)] = b.hash
            pathMap[entry.rel] = b.hash
            done.add(b.hash)
            patchBook(b.hash, x => ({ ...x, folderRef: { folderId: target.id, rel: entry.rel } }))
            added++
          } catch (e) {
            console.warn('存入书籍文件夹失败', b.title, e)
            failed++
          }
          await new Promise(r => setTimeout(r, 0))
        }
        endTask(tid)
        set({
          folders: get().folders.map(f =>
            f.id === target.id ? { ...f, known, paths: pathMap, exported: [...done], count: (f.count ?? 0) + added } : f,
          ),
        })
        persistFolders()
        const parts = [
          added && tr('存入 {n} 本其他设备的书', { n: added }),
          failed && tr('{n} 本存入失败', { n: failed }),
        ].filter(Boolean)
        if (parts.length) get().showToast(tr('书籍文件夹：{list}', { list: parts.join(isEn() ? ', ' : '，') }))
        // OneDrive 同步：刚存进 OneDrive 文件夹的书，等 OneDrive 客户端传上去后再同步一次，
        // 登记它在 OneDrive 里的位置、删掉 Readly/files 里多余的那份
        if (added && get().sync.provider === 'onedrive' && canSync()) setTimeout(() => get().runSync(), 60_000)
      })().finally(() => {
        collecting = null
      })
      return collecting
    },

    async scanFolders(manual = false) {
      if (!foldersSupported || !get().folders.length) return
      // 阅读时不扫描，退出阅读后再补
      if (get().reading) {
        deferredHeavy = true
        return
      }
      if (folderScan) return folderScan
      // 正在往收集文件夹里存书：这一轮先不扫，免得把刚写的文件当成新书
      if (collecting) return
      lastFolderScan = Date.now()
      set({ folderScanning: true })
      folderScan = (async () => {
        let added = 0
        let updated = 0
        let failedTotal = 0
        const live = (hash: string) => get().library.find(b => b.hash === hash && !b.deletedAt)
        for (const folder of get().folders) {
          const known = { ...folder.known }
          const paths = { ...folder.paths }
          const failed: string[] = []
          let error: string | undefined
          let count = 0
          try {
            const entries = await listFolder(folder)
            count = entries.length
            // 先挑出需要处理的文件：没变化的直接跳过
            const todo = entries.filter(e => {
              const mark = known[entryKey(e)]
              if (mark === SKIP_MARK) {
                failed.push(entryName(e))
                return false
              }
              if (mark && mark !== 'skip') {
                // 记住“路径 → 书”，以后这个路径的文件被修改时能认出是同一本书
                paths[e.rel] ??= mark
                const b = live(mark)
                if (b && !b.folderRef) patchBook(mark, x => ({ ...x, folderRef: { folderId: folder.id, rel: e.rel } }))
                return false
              }
              return true
            })
            const tid = todo.length ? startTask('scan', tr('书籍文件夹「{name}」', { name: folder.name }), { total: todo.length, loaded: 0, unit: 'items' }) : null
            let done = 0
            for (const e of todo) {
              // 扫描途中打开了书：立刻停下，退出阅读后接着扫
              if (get().reading) {
                deferredHeavy = true
                break
              }
              const key = entryKey(e)
              if (tid) updateTask(tid, { loaded: done++, detail: entryName(e) })
              try {
                const bytes = await readFolderEntry(folder, e).catch(() => null)
                // 暂时读不到（OneDrive 还没下到本机、被别的程序占着）：不算坏文件，下次扫描再试
                if (!bytes) {
                  failed.push(entryName(e))
                  continue
                }
                const hash = await hashBytes(bytes)
                const exist = live(hash)
                if (exist?.hasFile) {
                  // 内容和书架上某本完全一样（例如改了文件名、或是 Readly 自己写回的）
                  known[key] = exist.hash
                  paths[e.rel] = exist.hash
                  if (!exist.folderRef || exist.folderRef.rel !== e.rel)
                    patchBook(exist.hash, x => ({ ...x, folderRef: { folderId: folder.id, rel: e.rel } }))
                  continue
                }
                const prevHash = paths[e.rel]
                const prev = prevHash ? live(prevHash) : undefined
                if (prev) {
                  // 同一路径的文件被外部修改了（资源管理器 / 其他工具）：更新原来那本书，不新增重复的书
                  await get().updateBookFile(prev.hash, bytes, entryName(e), { folderId: folder.id, rel: e.rel })
                  known[key] = prev.hash
                  updated++
                  continue
                }
                const [rec] = await get().importFiles([new File([bytes as BlobPart], entryName(e))], { silent: true, quietErrors: true })
                if (rec) {
                  known[key] = rec.hash
                  paths[e.rel] = rec.hash
                  patchBook(rec.hash, x => ({ ...x, folderRef: { folderId: folder.id, rel: e.rel } }))
                  added++
                } else {
                  known[key] = SKIP_MARK
                  failed.push(entryName(e))
                  failedTotal++
                }
              } catch (err) {
                console.warn(tr('导入失败'), e.rel, err)
                known[key] = SKIP_MARK
                failed.push(entryName(e))
                failedTotal++
              }
              await new Promise(r => setTimeout(r, 0)) // 让出主线程
            }
            if (tid) endTask(tid)
          } catch (err) {
            error = err instanceof Error ? err.message : String(err)
          }
          set({
            folders: get().folders.map(f => (f.id === folder.id ? { ...f, known: { ...f.known, ...known }, paths: { ...f.paths, ...paths }, count, error, failed, lastScan: Date.now() } : f)),
          })
        }
        persistFolders()
        // 汇总成一条提示，不再每本书弹一次
        const parts = [
          added && tr('新增 {n} 本书', { n: added }),
          updated && tr('{n} 本书的文件有更新', { n: updated }),
          failedTotal && tr('{n} 本书文件损坏无法导入', { n: failedTotal }),
        ].filter(Boolean)
        if (parts.length) get().showToast(tr('书籍文件夹：{list}', { list: parts.join(isEn() ? ', ' : '，') }))
        else if (manual) get().showToast(tr('书籍文件夹没有新书'))
      })().finally(() => {
        folderScan = null
        set({ folderScanning: false })
        setTimeout(() => get().collectToFolder(), 0)
      })
      return folderScan
    },

    async importFiles(files, opts = {}) {
      const out: BookRecord[] = []
      const tid = files.length > 1 && !opts.silent ? startTask('import', tr('导入 {n} 本书', { n: files.length }), { total: files.length, loaded: 0, unit: 'items' }) : null
      for (const [i, file] of files.entries()) {
        if (tid) updateTask(tid, { loaded: i, detail: file.name })
        try {
          const parsed = await parseImport(file)
          out.push(await storeParsed(parsed, opts.localOnly ? { localOnly: true } : {}))
        } catch (e) {
          console.error(tr('导入失败：{name}', { name: file.name }), e)
          if (!opts.quietErrors) {
            const msg = e instanceof Error ? e.message : String(e)
            const friendly = /XML|parsing|groupBy|null|undefined/i.test(msg) ? tr('文件内部格式有误') : msg
            get().showToast(tr('《{name}》无法导入：{e}', { name: file.name.replace(/\.[^.]+$/, ''), e: friendly }))
          }
        }
      }
      if (tid) {
        updateTask(tid, { detail: files.length - out.length ? tr('成功 {ok} 本，失败 {bad} 本', { ok: out.length, bad: files.length - out.length }) : tr('成功 {ok} 本', { ok: out.length }) })
        endTask(tid)
      }
      if (out.length && !opts.silent) get().showToast(tr('已导入 {n} 本书', { n: out.length }))
      if (out.some(b => !b.localOnly) && canSync()) get().runSync()
      return out
    },

    async removeBook(hash, opts) {
      return get().removeBooks([hash], opts)
    },

    async removeBooks(hashes, opts = {}) {
      const result: RemoveResult = { filesDeleted: 0, filesFailed: 0 }
      const set_ = new Set(hashes)
      const recs = get().library.filter(b => set_.has(b.hash))
      if (!recs.length) return result
      const now = Date.now()
      await Promise.all(
        recs.flatMap(r => [removeFile(paths.book(r.hash, r.format)).catch(() => {}), removeFile(paths.cover(r.hash)).catch(() => {})]),
      )
      for (const r of recs) invalidateCover(r.hash)
      // 仅本机的书直接删掉；其余留下删除标记，让其它设备同步删除
      set({
        library: get()
          .library.filter(b => !(set_.has(b.hash) && b.localOnly))
          .map(b =>
            set_.has(b.hash) ? { ...b, deletedAt: now, metaUpdatedAt: now, updatedAt: now, hasFile: false, hasCover: false } : b,
          ),
      })
      persistLibrary()
      if (canSync()) {
        const e = engine()
        Promise.all(recs.filter(r => !r.localOnly).map(r => e.deleteFile(r))).finally(() => get().runSync())
      }

      // 同时删除书籍文件夹里的原文件（电脑端）
      const fileSet = new Set(opts.folderFiles ?? [])
      const withFiles = recs.filter(r => fileSet.has(r.hash) && folderFileOf(r, get().folders))
      if (withFiles.length) {
        // 等正在进行的扫描 / 收集结束：它们结束时会用自己的副本覆盖 known / paths，先等它们写完再改
        if (folderScan) await folderScan.catch(() => {})
        if (collecting) await collecting.catch(() => {})
        const removed = new Map<string, { rel: string; hash: string }[]>()
        for (const r of withFiles) {
          const hit = folderFileOf(r, get().folders)
          if (!hit) continue
          const rel = r.folderRef!.rel
          // 保险：这个路径现在记着的是另一本书（文件被替换过），就不删，免得误删别的书
          const owner = hit.folder.paths?.[rel]
          if (owner && owner !== r.hash) {
            result.filesFailed++
            continue
          }
          try {
            await deleteFolderFile(hit.folder.path!, rel)
            removed.set(hit.folder.id, [...(removed.get(hit.folder.id) ?? []), { rel, hash: r.hash }])
            result.filesDeleted++
          } catch (e) {
            console.warn('删除书籍文件夹里的文件失败', rel, e)
            result.filesFailed++
          }
        }
        if (removed.size) {
          // 文件没了：清掉这些文件的扫描记录与“已存入”标记（书以后回到书架时可以再存进来）
          set({
            folders: get().folders.map(f => {
              const list = removed.get(f.id)
              if (!list) return f
              const rels = new Set(list.map(x => x.rel))
              const gone = new Set(list.map(x => x.hash))
              const known = Object.fromEntries(Object.entries(f.known).filter(([k]) => !rels.has(keyRel(k))))
              const pathMap = Object.fromEntries(Object.entries(f.paths ?? {}).filter(([rel]) => !rels.has(rel)))
              return {
                ...f,
                known,
                paths: pathMap,
                exported: f.exported?.filter(h => !gone.has(h)),
                count: Math.max(0, (f.count ?? 0) - list.length),
              }
            }),
          })
          persistFolders()
          // 已删除记录上的文件夹归属也去掉
          const gone = new Set([...removed.values()].flat().map(x => x.hash))
          set({ library: get().library.map(b => (gone.has(b.hash) ? { ...b, folderRef: undefined } : b)) })
          persistLibrary()
        }
      }
      return result
    },

    setFolderDeleteMode(id, mode) {
      set({ folders: get().folders.map(f => (f.id === id ? { ...f, deleteFiles: mode } : f)) })
      persistFolders()
    },

    async reimportFolder(id) {
      // 等正在进行的扫描 / 收集结束，否则它们结束时会把旧的 known 写回来
      if (folderScan) await folderScan.catch(() => {})
      if (collecting) await collecting.catch(() => {})
      const folder = get().folders.find(f => f.id === id)
      if (!folder) return
      const live = new Set(get().library.filter(b => !b.deletedAt).map(b => b.hash))
      // 清掉指向“不在书架上的书”的记录（移除时保留了文件的书、以前导入失败的文件），下次扫描会重新读取这些文件；
      // 内容与已删除的记录相同时，storeParsed 会去掉 deletedAt，把原来的进度、书签一起恢复
      const known = Object.fromEntries(Object.entries(folder.known).filter(([, v]) => live.has(v)))
      const dropped = Object.keys(folder.known).length - Object.keys(known).length
      if (!dropped) {
        get().showToast(tr('「{name}」里的书都已在书架上', { name: folder.name }))
        return
      }
      set({ folders: get().folders.map(f => (f.id === id ? { ...f, known } : f)) })
      persistFolders()
      // 扫描结束后会顺手启动收集；若此刻正在收集，扫描会被跳过，所以再等一次
      if (collecting) await collecting.catch(() => {})
      await get().scanFolders(true)
    },

    async setLocalOnly(hash, localOnly) {
      const now = Date.now()
      patchBook(hash, b => ({ ...b, localOnly, updatedAt: now, metaUpdatedAt: now, syncedAt: undefined }))
      if (!localOnly && canSync()) {
        get().showToast(tr('正在上传到云端…'))
        const rec = get().library.find(b => b.hash === hash)!
        await engine()
          .uploadFile(rec)
          .catch(e => get().showToast(tr('上传失败：{e}', { e: e instanceof Error ? e.message : String(e) })))
        await get().runSync()
      }
    },

    saveProgress(hash, p) {
      patchBook(hash, b => ({ ...b, progress: p, lastReadAt: p.updatedAt, updatedAt: p.updatedAt }))
    },

    addBookmark(hash, bm) {
      const now = Date.now()
      const full: Bookmark = { ...bm, id: `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, createdAt: now, updatedAt: now }
      patchBook(hash, b => ({ ...b, bookmarks: [...b.bookmarks, full].sort((x, y) => x.fraction - y.fraction), updatedAt: now }))
    },

    removeBookmark(hash, id) {
      const now = Date.now()
      patchBook(hash, b => ({
        ...b,
        bookmarks: b.bookmarks.map(m => (m.id === id ? { ...m, deleted: true, updatedAt: now } : m)),
        updatedAt: now,
      }))
    },

    saveAnnotation(hash, a) {
      const now = Date.now()
      const id = a.id ?? `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`
      patchBook(hash, b => {
        const list = b.annotations ?? []
        const exist = list.find(x => x.id === id)
        const next: Annotation = exist ? { ...exist, ...a, id, updatedAt: now } : { ...a, id, createdAt: now, updatedAt: now }
        const annotations = (exist ? list.map(x => (x.id === id ? next : x)) : [...list, next]).sort((x, y) => x.fraction - y.fraction)
        return { ...b, annotations, updatedAt: now }
      })
      return id
    },

    removeAnnotation(hash, id) {
      const now = Date.now()
      patchBook(hash, b => ({
        ...b,
        annotations: (b.annotations ?? []).map(x => (x.id === id ? { ...x, deleted: true, updatedAt: now } : x)),
        updatedAt: now,
      }))
    },

    addReadingTime(hash, ms) {
      if (ms <= 0) return
      const { id, name } = getDevice()
      const day = dayKey()
      patchBook(hash, b => {
        const cur = b.readStats?.[id] ?? { ms: 0, days: {}, device: name }
        return {
          ...b,
          readStats: {
            ...b.readStats,
            [id]: { ms: cur.ms + ms, days: { ...cur.days, [day]: (cur.days?.[day] ?? 0) + ms }, device: name },
          },
          updatedAt: Date.now(),
        }
      })
    },

    async editBook(hash, meta) {
      const rec = get().library.find(b => b.hash === hash)
      if (!rec) return
      const title = meta.title.trim() || rec.title
      const author = meta.author.trim()
      const now = Date.now()
      // 1. 书架上的信息（随阅读记录同步到其他设备）
      patchBook(hash, b => ({ ...b, title, author, metaUpdatedAt: now, updatedAt: now }))
      // 2. EPUB：把新信息写进书籍文件本身，并写回书籍文件夹、上传云端
      let fileNote = ''
      if (rec.format === 'epub' && rec.hasFile) {
        try {
          const bytes = await readBytes(paths.book(hash, rec.format))
          if (!bytes) throw new Error(tr('本机没有这本书的文件'))
          const out = setEpubMetadata(bytes, { title, author })
          await writeBytes(paths.book(hash, rec.format), out)
          const t = Date.now()
          patchBook(hash, b => ({ ...b, size: out.byteLength, fileRev: t, fileRevLocal: t, pendingUpload: !b.localOnly, updatedAt: t }))
          if (await writeBackToFolder(get().library.find(b => b.hash === hash)!, out)) fileNote = tr('，并已写回书籍文件夹')
        } catch (e) {
          console.error(e)
          fileNote = tr('（书籍文件未修改：{e}）', { e: e instanceof Error ? e.message : String(e) })
        }
      }
      get().showToast(tr('已保存《{title}》', { title }) + fileNote)
      if (canSync()) get().runSync()
    },

    async setBookCover(hash, img) {
      const rec = get().library.find(b => b.hash === hash)
      if (!rec || rec.format !== 'epub' || !rec.hasFile) return false
      try {
        const bytes = await readBytes(paths.book(hash, rec.format))
        if (!bytes) throw new Error(tr('本机没有这本书的文件'))
        const out = img ? setEpubCover(bytes, img) : restoreEpubCover(bytes)
        if (!out) return false
        await writeBytes(paths.book(hash, rec.format), out)
        const t = Date.now()
        patchBook(hash, b => ({ ...b, size: out.byteLength, fileRev: t, fileRevLocal: t, pendingUpload: !b.localOnly, updatedAt: t }))
        // 书架上的封面图：从新文件里重新取
        await extractCover(hash, rec.format, out)
        const back = await writeBackToFolder(get().library.find(b => b.hash === hash)!, out).catch(e => {
          console.warn('写回书籍文件夹失败', e)
          return false
        })
        get().showToast((img ? tr('已更换封面') : tr('已恢复原封面')) + (back ? tr('，并已写回书籍文件夹') : ''))
        if (canSync()) get().runSync()
        return true
      } catch (e) {
        console.error(e)
        get().showToast(tr('封面没有改成：{e}', { e: e instanceof Error ? e.message : String(e) }))
        return false
      }
    },

    putOnlineRecord(rec) {
      const cur = get().library.find(b => b.hash === rec.hash)
      if (!cur) return putBooks([rec])
      // 旧版本建的记录是“仅本机、有文件”：改成随书架同步、没有文件
      if (cur.localOnly || cur.hasFile || cur.deletedAt)
        patchBook(cur.hash, b => ({ ...b, localOnly: undefined, hasFile: false, deletedAt: undefined, ...(b.deletedAt ? { metaUpdatedAt: Date.now() } : {}), updatedAt: Date.now() }))
    },

    setOnlineShelfRecord(base, shelved) {
      const now = Date.now()
      const cur = get().library.find(b => b.hash === base.hash)
      const online = { ...(cur?.online ?? base.online!), shelved, shelvedAt: now, cover: base.online?.cover || cur?.online?.cover }
      if (cur)
        patchBook(cur.hash, b => ({ ...b, online, localOnly: undefined, hasFile: false, deletedAt: undefined, metaUpdatedAt: now, updatedAt: now }))
      else putBooks([{ ...base, online, metaUpdatedAt: now, updatedAt: now }])
      get().syncQuick('push')
    },

    remapBookPositions(hash, remap) {
      const now = Date.now()
      // 位置写作 epubcfi(/6/N!…)，N = 2 × (阅读顺序里的序号 + 1)
      const fix = (cfi: string) =>
        cfi.replace(/^epubcfi\(\/6\/(\d+)/, (m, n: string) => {
          const j = remap[Number(n) / 2 - 1]
          return j === undefined || j < 0 ? m : `epubcfi(/6/${(j + 1) * 2}`
        })
      const touch = <T extends { cfi: string; updatedAt: number }>(x: T): T => {
        const cfi = fix(x.cfi)
        return cfi === x.cfi ? x : { ...x, cfi, updatedAt: now }
      }
      patchBook(hash, b => ({
        ...b,
        progress: b.progress && touch(b.progress),
        bookmarks: b.bookmarks.map(touch),
        annotations: b.annotations?.map(touch),
        updatedAt: now,
      }))
    },

    setBookSource(hash, source) {
      const now = Date.now()
      // 来源跟着书名作者一起按 metaUpdatedAt 同步
      patchBook(hash, b => ({ ...b, source, metaUpdatedAt: now, updatedAt: now }))
      get().syncQuick('push')
    },

    async writeBookToFolder(hash, bytes) {
      const rec = get().library.find(b => b.hash === hash)
      if (rec) await writeBackToFolder(rec, bytes).catch(e => console.warn('写回书籍文件夹失败', e))
    },

    async updateBookFile(hash, bytes, fileName, folderRef) {
      const rec = get().library.find(b => b.hash === hash)
      if (!rec) return
      // 和书架上的一模一样（多半是 Readly 或 OneDrive 自己刚写的）：没有改动，只记下位置
      const old = folderRef && rec.hasFile ? await readBytes(paths.book(hash, rec.format)).catch(() => null) : null
      if (old && sameBytes(old, bytes)) {
        patchBook(hash, b => ({ ...b, folderRef, ...(b.pendingUpload ? {} : { fileRevLocal: b.fileRev }) }))
        return
      }
      const parsed = await parseImport(new File([bytes as BlobPart], fileName))
      await writeBytes(paths.book(hash, rec.format), bytes)
      if (parsed.cover) {
        await writeBytes(paths.cover(hash), new Uint8Array(await parsed.cover.arrayBuffer()))
        invalidateCover(hash)
      }
      const now = Date.now()
      // 文件指纹（OneDrive 用它核对版本）
      const qx = isTauri
        ? await import('@tauri-apps/api/core')
            .then(m => m.invoke<string>('book_quickxor', { file: paths.book(hash, rec.format) }))
            .catch(() => '')
        : ''
      const latest = get().library.find(b => b.hash === hash) ?? rec
      // 书籍文件夹里出现的正是其他设备改过、记录里说的那个版本（OneDrive 客户端刚把它下下来）：
      // 只是把本机补到这个版本，不算本机的修改
      if (folderRef && qx && latest.fileQx === qx && (latest.fileRev ?? 0) > (latest.fileRevLocal ?? 0)) {
        patchBook(hash, b => ({
          ...b,
          size: bytes.byteLength,
          hasFile: true,
          hasCover: b.hasCover || !!parsed.cover,
          coverRev: parsed.cover ? now : b.coverRev,
          fileRevLocal: b.fileRev,
          folderRef: folderRef ?? b.folderRef,
          updatedAt: now,
        }))
        return
      }
      patchBook(hash, b => ({
        ...b,
        ...(qx ? { fileQx: qx } : { fileQx: undefined }),
        // 文件里的书名作者是外部改的：以文件为准
        title: parsed.rec.title,
        author: parsed.rec.author,
        metaUpdatedAt: now,
        size: bytes.byteLength,
        hasFile: true,
        hasCover: b.hasCover || !!parsed.cover,
        coverRev: parsed.cover ? now : b.coverRev,
        fileRev: now,
        fileRevLocal: now,
        pendingUpload: !b.localOnly,
        folderRef: folderRef ?? b.folderRef,
        updatedAt: now,
      }))
      if (canSync()) setTimeout(() => get().runSync(), 1000)
    },

    clearStats(hashes) {
      const now = Date.now()
      const s = new Set(hashes)
      set({
        library: get().library.map(b => (s.has(b.hash) ? { ...b, readStats: undefined, statsClearedAt: now, updatedAt: now } : b)),
      })
      persistLibrary()
      get().syncQuick('push')
    },

    updateSettings(fn) {
      set({ settings: { ...fn(get().settings), updatedAt: Date.now() } })
      persistSettings()
    },

    updateSync(patch) {
      const prev = get().sync
      set({ sync: { ...prev, ...patch } })
      if (
        patch.url !== undefined ||
        patch.root !== undefined ||
        patch.username !== undefined ||
        (patch.provider !== undefined && patch.provider !== prev.provider) ||
        (patch.odAccount !== undefined && patch.odAccount !== prev.odAccount)
      )
        syncState = { etags: {}, scanned: {} }
      persistSync()
      scheduleAuto()
    },

    async loginOneDrive(clientId) {
      const id = clientId.trim()
      if (!id) return false
      const gen = ++odLoginGen
      // iOS：用户自己关掉应用内浏览器 = 取消登录（和点“取消登录”一样，不当成失败）
      const w = window as unknown as { __readlySafariClosed?: () => void }
      const onClose = () => gen === odLoginGen && get().cancelOneDriveLogin()
      w.__readlySafariClosed = onClose
      try {
        log(tr('正在打开浏览器登录 OneDrive…'))
        const r = await loginOneDrive(id, url => openUrl(url))
        // 等待期间被取消或又发起了新的登录：这次的结果不算数
        if (gen !== odLoginGen) return null
        get().updateSync({
          provider: 'onedrive',
          odClientId: id,
          odRefresh: r.refreshToken,
          odAccount: r.account,
          odSince: get().sync.odSince ?? Date.now(),
          enabled: true,
        })
        log(tr('已登录 OneDrive：{name}', { name: r.account || id }))
        bringToFront()
        setTimeout(() => get().runSync(), 300)
        return true
      } catch (e) {
        // 主动取消的不算失败：不弹提示
        if (gen !== odLoginGen) return null
        log(tr('OneDrive 登录失败：{e}', { e: e instanceof Error ? e.message : String(e) }))
        get().showToast(tr('OneDrive 登录失败：{e}', { e: e instanceof Error ? e.message : String(e) }))
        bringToFront()
        return false
      } finally {
        if (w.__readlySafariClosed === onClose) w.__readlySafariClosed = undefined
      }
    },

    cancelOneDriveLogin() {
      odLoginGen++
      void cancelOneDriveLogin()
    },

    logoutOneDrive() {
      forgetOneDrive()
      get().updateSync({ odRefresh: '', odAccount: '' })
      log(tr('已退出 OneDrive'))
    },

    async testSync(cfg) {
      try {
        log(tr('测试连接…'))
        await engine(cfg).test()
        log(tr('连接成功'))
        return true
      } catch (e) {
        log(tr('连接失败：{e}', { e: e instanceof Error ? e.message : String(e) }))
        return false
      }
    },

    async runSync() {
      if (!canSync()) return
      if (syncing) {
        // 这一轮已经过了一半，刚加的书、刚改的封面可能赶不上：结束后再补一轮
        syncAgain = true
        return syncing
      }
      set({ syncStatus: 'syncing' })
      const light = !!get().reading
      // 同步途中换了账号 / 目录时 syncState 会换成新的一份：这一轮的结果只记在自己那份里
      const memo = syncState
      const taskId = startTask('sync', light ? tr('同步阅读记录（阅读中，书籍文件稍后同步）') : tr('全量同步'))
      currentSyncTask = taskId
      syncing = (async () => {
        try {
          if (light) deferredHeavy = true
          else held = null
          await engine().syncAll({ light })
          memo.lastSyncAt = Date.now()
          set({ syncStatus: 'ok', lastSyncAt: memo.lastSyncAt, ...(light ? {} : { held }) })
          persistSync()
          endTask(taskId)
          void purgeDeletedFiles()
          // 同步下来的新书：存一份到电脑的书籍文件夹（OneDrive 等会继续同步）
          if (!light) setTimeout(() => get().collectToFolder(), 0)
        } catch (e) {
          console.error(e)
          const msg = e instanceof Error ? e.message : String(e)
          set({ syncStatus: 'error' })
          log(tr('同步失败：{e}', { e: msg }))
          endTask(taskId, e)
        } finally {
          syncing = null
          currentSyncTask = null
          if (!light) filesPass = false
          const again = syncAgain
          syncAgain = false
          if ((memo !== syncState || again) && canSync()) setTimeout(() => get().runSync(), 0)
        }
      })()
      return syncing
    },

    decideFiles(choice) {
      if (choice === 'demand') {
        get().updateSync({ autoDownload: false })
        set({ held: get().held && { ...get().held!, reason: 'demand' } })
        return
      }
      // 选过一次就不再问；“等 Wi-Fi”时确保省流是开着的
      get().updateSync({ autoDownload: true, ...(choice === 'wifi' && get().sync.dataSaver === 'off' ? { dataSaver: 'auto' as const } : {}) })
      const start = () => {
        filesPass = choice === 'now'
        get().runSync()
      }
      // 正好在同步：等这一轮结束再开始，不然“全部下载”会落空
      if (syncing) void syncing.then(start)
      else start()
    },

    async syncQuick(mode, timeoutMs = 0) {
      if (!canSync()) return
      const e = engine()
      const task = (async () => {
        // 拉取：并行条件请求其他设备的文件；上传：只传本机一个文件（没变就跳过）
        if (mode !== 'push') await runTask('pull', tr('拉取其他设备的阅读进度'), () => e.pull())
        if (mode !== 'pull') {
          // 上传前先判断有没有变化，没变化就不产生任务记录
          const id = startTask('push', tr('上传本机阅读记录'))
          const sent = await e.push().catch(err => {
            endTask(id, err)
            throw err
          })
          if (sent) endTask(id)
          else useTasks.setState(s => ({ tasks: s.tasks.filter(t => t.id !== id) }))
        }
        persistSync()
      })().catch(err => console.warn('快速同步失败', err))
      if (timeoutMs) await Promise.race([task, new Promise(r => setTimeout(r, timeoutMs))])
      else await task
    },

    async loadBookFile(rec) {
      const local = await readBytes(paths.book(rec.hash, rec.format))
      if (local) return local
      if (!canSync()) throw new Error(tr('本机没有这本书的文件，且未配置同步'))
      const mb = rec.size ? `${(rec.size / 1048576).toFixed(1)} MB` : ''
      get().showToast(saverActive() && isMetered() && mb ? tr('正在用流量下载（{size}）…', { size: mb }) : tr('正在从云端下载…'))
      const bytes = await engine().downloadFile(rec)
      // 连同文件版本一起记下，否则改过信息的书下次同步又会整本再下一遍
      patchBook(rec.hash, b => ({ ...b, hasFile: true, fileRevLocal: rec.fileRev ?? b.fileRevLocal, size: bytes.byteLength }))
      return bytes
    },

    async importFont(file) {
      const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
      if (!['ttf', 'otf', 'woff', 'woff2'].includes(ext)) {
        get().showToast(tr('仅支持 ttf / otf / woff / woff2 字体'))
        return
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      const font: CustomFont = { id: Date.now().toString(36), name: file.name.replace(/\.[^.]+$/, ''), fileName: file.name, ext }
      await writeBytes(paths.font(font.id, ext), bytes)
      registerCustomFont(font, bytes)
      const fonts = [...get().customFonts, font]
      set({ customFonts: fonts })
      await writeJSON(paths.fonts, fonts)
      get().showToast(tr('已添加字体：{name}', { name: font.name }))
    },

    async removeFont(id) {
      const font = get().customFonts.find(f => f.id === id)
      if (!font) return
      unregisterCustomFont(id)
      await removeFile(paths.font(id, font.ext)).catch(() => {})
      const fonts = get().customFonts.filter(f => f.id !== id)
      set({ customFonts: fonts })
      await writeJSON(paths.fonts, fonts)
      get().updateSettings(st => ({
        ...st,
        uiFont: st.uiFont === `custom:${id}` ? 'anthropic-sans' : st.uiFont,
        reading: { ...st.reading, font: st.reading.font === `custom:${id}` ? 'anthropic-serif' : st.reading.font },
      }))
    },

    openReader(hash) {
      // 合上书：先把最后的进度和阅读时长记下来，书架显示出来时就是最新的
      if (!hash && get().reading) runBeforeLeave()
      set({ reading: hash })
      markSession(hash)
      // 退出阅读：把阅读期间推迟的重活（书籍文件传输、文件夹扫描）补上
      if (!hash && deferredHeavy) {
        deferredHeavy = false
        setTimeout(() => {
          if (get().reading) return
          get().runSync()
          get().scanFolders()
        }, 1500)
      }
    },

    showToast(msg) {
      set({ toast: msg })
      clearTimeout(toastTimer)
      toastTimer = setTimeout(() => set({ toast: null }), 2600)
    },
  }
})

const zhCompare = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' }).compare

export const visibleBooks = (lib: BookRecord[], sort: ShelfSort = 'recent') => {
  const recent = (a: BookRecord, b: BookRecord) => (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt)
  const by: Record<ShelfSort, (a: BookRecord, b: BookRecord) => number> = {
    recent,
    added: (a, b) => b.addedAt - a.addedAt,
    title: (a, b) => zhCompare(a.title, b.title),
    author: (a, b) => zhCompare(a.author || '￿', b.author || '￿') || zhCompare(a.title, b.title),
    progress: (a, b) => (b.progress?.fraction ?? -1) - (a.progress?.fraction ?? -1) || recent(a, b),
  }
  return lib.filter(b => !b.deletedAt).sort(by[sort] ?? recent)
}

/** 没被删除的分类，按顺序排好 */
export const liveCategories = (list: Category[]) => list.filter(c => !c.deleted).sort((a, b) => a.order - b.order || a.updatedAt - b.updatedAt)

/**
 * 阅读时书架、统计等页面保持挂载但不更新：阅读期间选择器一直返回进书前的那份数据，
 * 翻页保存进度不会让上百本书跟着重新计算；合上书的那一刻再一次性换成最新数据。
 */
export function useShelf<T>(selector: (s: State) => T): T {
  const last = useRef<{ v: T } | null>(null)
  const v = useStore(s => (s.reading && last.current ? last.current.v : selector(s)))
  last.current = { v }
  return v
}
