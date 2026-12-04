// Readly 的 iOS 原生功能：对应安卓 MainActivity 里注入的 ReadlyAndroid 桥。
// 前端经 Rust 的 `plugin:readly-ios|call` 转进来，method 就是下面的 @objc 方法名。
// 需要回调网页的地方（音量键）直接在 WKWebView 里执行 window.__readlyXxx(...)，和安卓保持一致。

import AVFoundation
import CryptoKit
import MediaPlayer
import SafariServices
import Security
import Tauri
import UIKit
import UniformTypeIdentifiers
import WebKit

// MARK: - 参数

struct OnArgs: Decodable { let on: Bool }
struct ValueArgs: Decodable { let value: String }
struct NumberArgs: Decodable { let value: Double }
struct UrlArgs: Decodable { let url: String }
struct ShareArgs: Decodable {
  let path: String
  var mime: String?
  var title: String?
}
struct BarsArgs: Decodable {
  var hidden: Bool?
  var dark: Bool?
}
struct HapticArgs: Decodable { var style: String? }
struct FolderArgs: Decodable { let uri: String }
struct FolderFileArgs: Decodable {
  let uri: String
  let id: String
  let name: String
}
struct PutArgs: Decodable {
  let url: String
  let auth: String
  /// 已经 gzip 过的请求体，base64
  let body: String
}

class ReadlyPlugin: Plugin {
  weak var webView: WKWebView?

  public override func load(webview: WKWebView) {
    self.webView = webview
    NotificationCenter.default.addObserver(
      self, selector: #selector(appWillResignActive), name: UIApplication.willResignActiveNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(appDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
  }

  private func eval(_ js: String) {
    DispatchQueue.main.async { self.webView?.evaluateJavaScript(js, completionHandler: nil) }
  }

  private var topViewController: UIViewController? {
    var vc = manager.viewController ?? keyWindow?.rootViewController
    while let presented = vc?.presentedViewController { vc = presented }
    return vc
  }

  private var keyWindow: UIWindow? {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap { $0.windows }
      .first { $0.isKeyWindow } ?? UIApplication.shared.windows.first
  }

  // MARK: - 屏幕常亮、触感

  @objc public func setKeepScreenOn(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(OnArgs.self)
    DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = args.on }
    invoke.resolve()
  }

  @objc public func haptic(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(HapticArgs.self)
    DispatchQueue.main.async {
      switch args.style {
      case "medium": UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      case "select": UISelectionFeedbackGenerator().selectionChanged()
      default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
      }
    }
    invoke.resolve()
  }

  // MARK: - 状态栏、底部小白条、深浅色

  /// Tauri 的根视图控制器不归我们管：给这一个实例换成动态子类，覆盖状态栏/小白条相关的几个属性
  static var statusHidden = false
  static var statusDark = false
  private var patchedRoot = false

  private func patchRootViewController() {
    guard !patchedRoot, let vc = keyWindow?.rootViewController ?? manager.viewController else { return }
    patchedRoot = true
    let base: AnyClass = object_getClass(vc)!
    let name = "Readly_" + NSStringFromClass(base)
    var sub: AnyClass? = NSClassFromString(name)
    if sub == nil, let created = objc_allocateClassPair(base, name, 0) {
      let hidden: @convention(block) (AnyObject) -> Bool = { _ in ReadlyPlugin.statusHidden }
      let style: @convention(block) (AnyObject) -> Int = { _ in
        ReadlyPlugin.statusDark ? UIStatusBarStyle.lightContent.rawValue : UIStatusBarStyle.darkContent.rawValue
      }
      let animation: @convention(block) (AnyObject) -> Int = { _ in UIStatusBarAnimation.fade.rawValue }
      class_addMethod(
        created, #selector(getter: UIViewController.prefersStatusBarHidden), imp_implementationWithBlock(hidden), "B@:")
      class_addMethod(
        created, #selector(getter: UIViewController.prefersHomeIndicatorAutoHidden), imp_implementationWithBlock(hidden),
        "B@:")
      class_addMethod(
        created, #selector(getter: UIViewController.preferredStatusBarStyle), imp_implementationWithBlock(style), "q@:")
      class_addMethod(
        created, #selector(getter: UIViewController.preferredStatusBarUpdateAnimation),
        imp_implementationWithBlock(animation), "q@:")
      objc_registerClassPair(created)
      sub = created
    }
    if let sub = sub { object_setClass(vc, sub) }
  }

  private func refreshBars() {
    patchRootViewController()
    guard let vc = keyWindow?.rootViewController ?? manager.viewController else { return }
    UIView.animate(withDuration: 0.2) { vc.setNeedsStatusBarAppearanceUpdate() }
    vc.setNeedsUpdateOfHomeIndicatorAutoHidden()
  }

  /// hidden：沉浸阅读时隐藏状态栏、让小白条自动隐藏；dark：页面是深色（状态栏用浅色文字）
  @objc public func setBars(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(BarsArgs.self)
    DispatchQueue.main.async {
      if let h = args.hidden { ReadlyPlugin.statusHidden = h }
      if let d = args.dark { ReadlyPlugin.statusDark = d }
      self.refreshBars()
    }
    invoke.resolve()
  }

  /// 原生控件（键盘、分享面板、文件选择器）的深浅色跟随 Readly 的主题设置
  @objc public func setThemeMode(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ValueArgs.self)
    DispatchQueue.main.async {
      let style: UIUserInterfaceStyle = args.value == "dark" ? .dark : args.value == "light" ? .light : .unspecified
      UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
        .flatMap { $0.windows }
        .forEach { $0.overrideUserInterfaceStyle = style }
    }
    invoke.resolve()
  }

  // MARK: - 屏幕亮度（只在 Readly 前台时生效，离开时还原系统亮度）

  private var savedBrightness: CGFloat? = nil
  private var wantedBrightness: CGFloat? = nil

  @objc public func setBrightness(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(NumberArgs.self)
    DispatchQueue.main.async {
      if args.value < 0 {
        self.wantedBrightness = nil
        if let s = self.savedBrightness { UIScreen.main.brightness = s }
        self.savedBrightness = nil
      } else {
        if self.savedBrightness == nil { self.savedBrightness = UIScreen.main.brightness }
        let v = CGFloat(min(1, max(0.01, args.value)))
        self.wantedBrightness = v
        UIScreen.main.brightness = v
      }
    }
    invoke.resolve()
  }

  @objc func appWillResignActive() {
    if let s = savedBrightness { UIScreen.main.brightness = s }
  }

  @objc func appDidBecomeActive() {
    if let w = wantedBrightness {
      savedBrightness = UIScreen.main.brightness
      UIScreen.main.brightness = w
    }
    if volumeKeysOn { startVolumeKeys() }
  }

  // MARK: - 音量键翻页
  // iOS 不提供音量键事件：监听系统音量变化，变化后立刻把音量调回去，并隐藏系统音量提示

  private var volumeKeysOn = false
  private var volumeObservation: NSKeyValueObservation?
  private var volumeView: MPVolumeView?
  private var baseVolume: Float = 0.5
  private var resetting = false

  @objc public func setVolumeKeys(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(OnArgs.self)
    DispatchQueue.main.async {
      self.volumeKeysOn = args.on
      if args.on { self.startVolumeKeys() } else { self.stopVolumeKeys() }
    }
    invoke.resolve()
  }

  private var volumeSlider: UISlider? {
    volumeView?.subviews.compactMap { $0 as? UISlider }.first
  }

  private func startVolumeKeys() {
    stopVolumeKeys()
    let session = AVAudioSession.sharedInstance()
    // ambient + 混音：不打断正在播放的音乐
    try? session.setCategory(.ambient, options: [.mixWithOthers])
    try? session.setActive(true)
    // 放一个看不见的系统音量控件：有它在，按音量键时不会弹出系统音量提示
    let v = MPVolumeView(frame: CGRect(x: -2000, y: -2000, width: 10, height: 10))
    v.alpha = 0.01
    v.isUserInteractionEnabled = false
    keyWindow?.addSubview(v)
    volumeView = v
    baseVolume = session.outputVolume
    // 音量在最大/最小时再按同方向就不会变化：先挪开一点
    if baseVolume >= 0.99 || baseVolume <= 0.01 {
      baseVolume = baseVolume >= 0.99 ? 0.9375 : 0.0625
      setSystemVolume(baseVolume)
    }
    volumeObservation = session.observe(\.outputVolume, options: [.new, .old]) { [weak self] _, change in
      guard let self = self, let new = change.newValue else { return }
      DispatchQueue.main.async {
        if self.resetting {
          if abs(new - self.baseVolume) < 0.001 { self.resetting = false }
          return
        }
        if abs(new - self.baseVolume) < 0.001 { return }
        let dir = new > self.baseVolume ? "up" : "down"
        self.eval("window.__readlyVolumeKey && window.__readlyVolumeKey('\(dir)')")
        self.setSystemVolume(self.baseVolume)
      }
    }
  }

  private func setSystemVolume(_ value: Float) {
    resetting = true
    // MPVolumeView 刚加到窗口上时滑块还没准备好，稍等一下再设
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
      self.volumeSlider?.setValue(value, animated: false)
      self.volumeSlider?.sendActions(for: .valueChanged)
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.resetting = false }
    }
  }

  private func stopVolumeKeys() {
    volumeObservation?.invalidate()
    volumeObservation = nil
    volumeView?.removeFromSuperview()
    volumeView = nil
    resetting = false
  }

  // MARK: - 打开网页（应用内 Safari：OneDrive 登录时 Readly 留在前台，本机回调服务器才收得到）

  private weak var safari: SFSafariViewController?

  @objc public func openUrl(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(UrlArgs.self)
    guard let url = URL(string: args.url), url.scheme == "https" || url.scheme == "http" else {
      invoke.reject("只支持网页地址")
      return
    }
    DispatchQueue.main.async {
      let vc = SFSafariViewController(url: url)
      vc.dismissButtonStyle = .close
      self.safari = vc
      self.topViewController?.present(vc, animated: true)
      invoke.resolve()
    }
  }

  /// 登录完成后关掉应用内浏览器，回到 Readly
  @objc public func bringToFront(_ invoke: Invoke) {
    DispatchQueue.main.async {
      self.safari?.dismiss(animated: true)
      invoke.resolve()
    }
  }

  // MARK: - 分享文件（诊断日志、导出）

  @objc public func shareFile(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ShareArgs.self)
    let url = URL(fileURLWithPath: args.path)
    DispatchQueue.main.async {
      guard let top = self.topViewController else {
        invoke.reject("没有可用的窗口")
        return
      }
      let vc = UIActivityViewController(activityItems: [url], applicationActivities: nil)
      if let pop = vc.popoverPresentationController {
        pop.sourceView = top.view
        pop.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.maxY - 80, width: 1, height: 1)
        pop.permittedArrowDirections = []
      }
      top.present(vc, animated: true)
      invoke.resolve()
    }
  }

  // MARK: - 敏感信息加密（WebDAV 密码、OneDrive 令牌）：AES-GCM，密钥放在钥匙串里、只留在本机

  private static let keyService = "com.readly.reader.secret"
  private static let keyAccount = "aes-gcm-key"

  private func secretKey() throws -> SymmetricKey {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: ReadlyPlugin.keyService,
      kSecAttrAccount as String: ReadlyPlugin.keyAccount,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var out: CFTypeRef?
    if SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data {
      return SymmetricKey(data: data)
    }
    let key = SymmetricKey(size: .bits256)
    let data = key.withUnsafeBytes { Data($0) }
    let add: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: ReadlyPlugin.keyService,
      kSecAttrAccount as String: ReadlyPlugin.keyAccount,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      kSecValueData as String: data,
    ]
    let status = SecItemAdd(add as CFDictionary, nil)
    if status != errSecSuccess { throw NSError(domain: "Readly", code: Int(status)) }
    return key
  }

  @objc public func protectSecret(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ValueArgs.self)
    do {
      let box = try AES.GCM.seal(Data(args.value.utf8), using: try secretKey())
      invoke.resolve(["value": box.combined?.base64EncodedString() ?? ""])
    } catch {
      invoke.resolve(["value": ""])
    }
  }

  /// 解不开（重装后钥匙串里的密钥变了）返回 "\u{0}"，和安卓一致，前端会提示重新输入
  @objc public func unprotectSecret(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ValueArgs.self)
    do {
      guard let data = Data(base64Encoded: args.value) else { throw NSError(domain: "Readly", code: 1) }
      let plain = try AES.GCM.open(try AES.GCM.SealedBox(combined: data), using: try secretKey())
      invoke.resolve(["value": String(decoding: plain, as: UTF8.self)])
    } catch {
      invoke.resolve(["value": "\u{0}"])
    }
  }

  // MARK: - 切到后台时上传阅读记录（申请一小段后台时间，网页被挂起也能传完）

  @objc public func backgroundPut(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PutArgs.self)
    guard let url = URL(string: args.url), let body = Data(base64Encoded: args.body) else {
      invoke.resolve(["value": false])
      return
    }
    var task: UIBackgroundTaskIdentifier = .invalid
    let end = {
      if task != .invalid {
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
      }
    }
    // beginBackgroundTask 可以在任意线程调用（不要 main.sync：调用可能本来就在主线程上，会死锁）
    task = UIApplication.shared.beginBackgroundTask(withName: "readly-sync", expirationHandler: end)
    var req = URLRequest(url: url, timeoutInterval: 15)
    req.httpMethod = "PUT"
    req.setValue(args.auth, forHTTPHeaderField: "Authorization")
    req.setValue("application/gzip", forHTTPHeaderField: "Content-Type")
    URLSession.shared.uploadTask(with: req, from: body) { _, resp, err in
      if let err = err { NSLog("Readly 后台上传失败: \(err)") }
      else if let http = resp as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
        NSLog("Readly 后台上传失败: HTTP \(http.statusCode)")
      }
      DispatchQueue.main.async(execute: end)
    }.resume()
    invoke.resolve(["value": true])
  }

  // MARK: - 书籍文件夹：选一个文件夹（“文件”App 里的任意位置，包括 iCloud 云盘），记住访问授权

  private var folderInvoke: Invoke?

  @objc public func pickFolder(_ invoke: Invoke) {
    DispatchQueue.main.async {
      self.folderInvoke = invoke
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.folder])
      picker.delegate = self
      picker.allowsMultipleSelection = false
      self.topViewController?.present(picker, animated: true)
    }
  }

  /// 前端存的 uri：ios-bookmark:<base64 书签>
  private func resolveFolder(_ uri: String) throws -> URL {
    guard uri.hasPrefix("ios-bookmark:"), let data = Data(base64Encoded: String(uri.dropFirst(13))) else {
      throw NSError(domain: "Readly", code: 2, userInfo: [NSLocalizedDescriptionKey: "文件夹授权无效，请重新添加"])
    }
    var stale = false
    return try URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
  }

  /// 递归列出文件夹里的 epub / txt，返回和安卓相同格式的 JSON 字符串；id 就是相对路径
  @objc public func scanFolder(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(FolderArgs.self)
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        let root = try self.resolveFolder(args.uri)
        let ok = root.startAccessingSecurityScopedResource()
        defer { if ok { root.stopAccessingSecurityScopedResource() } }
        var items: [[String: Any]] = []
        let keys: [URLResourceKey] = [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey, .nameKey]
        let fm = FileManager.default
        let rootPath = root.standardizedFileURL.path
        if let en = fm.enumerator(at: root, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles]) {
          for case let url as URL in en {
            if en.level > 7 { en.skipDescendants(); continue }
            let v = try? url.resourceValues(forKeys: Set(keys))
            if v?.isDirectory == true { continue }
            var name = url.lastPathComponent
            var fileURL = url
            // iCloud 云盘里还没下载的文件：名字是 .xxx.epub.icloud，先让系统下载，下次扫描再导入
            if name.hasPrefix("."), name.hasSuffix(".icloud") {
              name = String(name.dropFirst().dropLast(7))
              fileURL = url.deletingLastPathComponent().appendingPathComponent(name)
              try? fm.startDownloadingUbiquitousItem(at: fileURL)
              continue
            }
            let lower = name.lowercased()
            guard lower.hasSuffix(".epub") || lower.hasSuffix(".txt") else { continue }
            var rel = fileURL.standardizedFileURL.path
            if rel.hasPrefix(rootPath) { rel = String(rel.dropFirst(rootPath.count)) }
            while rel.hasPrefix("/") { rel.removeFirst() }
            let mtime = (v?.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000
            items.append(["rel": rel, "size": v?.fileSize ?? 0, "mtime": Int64(mtime), "id": rel])
          }
        }
        let json = String(data: try JSONSerialization.data(withJSONObject: items), encoding: .utf8) ?? "[]"
        invoke.resolve(["value": json])
      } catch {
        let msg = (error as NSError).localizedDescription
        let json =
          (try? JSONSerialization.data(withJSONObject: ["error": "无法读取文件夹（授权可能已失效）：\(msg)"]))
          .flatMap { String(data: $0, encoding: .utf8) } ?? "{\"error\":\"无法读取文件夹\"}"
        invoke.resolve(["value": json])
      }
    }
  }

  /// 把文件夹里的一本书复制到缓存目录（Caches/readly-folder），返回路径，由 Rust 的 read_cache_file 读取后删除
  @objc public func copyFolderFile(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(FolderFileArgs.self)
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        let root = try self.resolveFolder(args.uri)
        let ok = root.startAccessingSecurityScopedResource()
        defer { if ok { root.stopAccessingSecurityScopedResource() } }
        let src = root.appendingPathComponent(args.id)
        let fm = FileManager.default
        let dir = fm.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("readly-folder")
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let safe = args.name.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: ":", with: "_")
        let out = dir.appendingPathComponent("\(UInt64(Date().timeIntervalSince1970 * 1e6))-\(safe)")
        var coordErr: NSError?
        var copyErr: Error?
        // 经过文件协调读取：iCloud 文件会等它下载完
        NSFileCoordinator().coordinate(readingItemAt: src, options: [], error: &coordErr) { url in
          do { try fm.copyItem(at: url, to: out) } catch { copyErr = error }
        }
        if let e = coordErr { throw e }
        if let e = copyErr { throw e }
        invoke.resolve(["value": out.path])
      } catch {
        NSLog("Readly 复制文件夹里的书失败: \(error)")
        invoke.resolve(["value": ""])
      }
    }
  }

  @objc public func releaseFolder(_ invoke: Invoke) {
    invoke.resolve()
  }
}

extension ReadlyPlugin: UIDocumentPickerDelegate {
  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let invoke = folderInvoke else { return }
    folderInvoke = nil
    guard let url = urls.first else {
      invoke.resolve(["value": nil])
      return
    }
    let ok = url.startAccessingSecurityScopedResource()
    defer { if ok { url.stopAccessingSecurityScopedResource() } }
    do {
      let data = try url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
      invoke.resolve(["value": ["uri": "ios-bookmark:" + data.base64EncodedString(), "name": url.lastPathComponent]])
    } catch {
      invoke.reject("无法记住这个文件夹：\(error.localizedDescription)")
    }
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    folderInvoke?.resolve(["value": nil])
    folderInvoke = nil
  }
}

@_cdecl("init_plugin_readly_ios")
public func initPlugin() -> Plugin {
  return ReadlyPlugin()
}
