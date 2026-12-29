// Readly 的 iOS 原生功能：对应安卓 MainActivity 里注入的 ReadlyAndroid 桥。
// 前端经 Rust 的 `plugin:readly-ios|call` 转进来，method 就是下面的 @objc 方法名（Rust 端有白名单）。
// 需要回调网页的地方（音量键）直接在 WKWebView 里执行 window.__readlyXxx(...)，和安卓保持一致。
// 插件方法在 Tauri 的后台 IPC 队列上被调用：碰 UIKit 的部分一律切到主线程。

import AVFoundation
import CryptoKit
import MediaPlayer
import Network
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
struct TextArgs: Decodable { let text: String }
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

class ReadlyPlugin: Plugin, SFSafariViewControllerDelegate {
  weak var webView: WKWebView?
  private var observersAdded = false

  public override func load(webview: WKWebView) {
    self.webView = webview
    // iOS 26 起系统会在滚动内容的顶边、底边盖一层渐隐模糊，书架标题和底栏会发虚
    #if compiler(>=6.2)
    if #available(iOS 26.0, *) {
      webview.scrollView.topEdgeEffect.isHidden = true
      webview.scrollView.bottomEdgeEffect.isHidden = true
    }
    #endif
    if !observersAdded {
      observersAdded = true
      let nc = NotificationCenter.default
      nc.addObserver(self, selector: #selector(appWillResignActive), name: UIApplication.willResignActiveNotification, object: nil)
      nc.addObserver(self, selector: #selector(appDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
      nc.addObserver(
        self, selector: #selector(audioRouteChanged), name: AVAudioSession.routeChangeNotification, object: nil)
      nc.addObserver(
        self, selector: #selector(audioInterrupted(_:)), name: AVAudioSession.interruptionNotification, object: nil)
    }
    // 前端可能在网页建好之前就设过状态栏：这里补一次
    DispatchQueue.main.async { self.refreshBars() }
  }

  private func eval(_ js: String) {
    DispatchQueue.main.async { self.webView?.evaluateJavaScript(js, completionHandler: nil) }
  }

  /// Tauri 的主视图控制器（tao 的 TaoUIViewController）
  private var rootViewController: UIViewController? {
    manager.viewController ?? webView?.window?.rootViewController ?? keyWindow?.rootViewController
  }

  private var topViewController: UIViewController? {
    var vc = rootViewController
    while let presented = vc?.presentedViewController { vc = presented }
    return vc
  }

  private var keyWindow: UIWindow? {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap { $0.windows }
      .first { $0.isKeyWindow } ?? UIApplication.shared.windows.first
  }

  // MARK: - 网络：是不是流量（省流模式）

  private var pathMonitor: NWPathMonitor?
  private var lastMetered: Bool?

  /// 开始监听；是流量（或系统开了低数据模式）时告诉前端，之后变化了再告诉
  @objc public func watchNetwork(_ invoke: Invoke) {
    DispatchQueue.main.async {
      self.lastMetered = nil
      self.pathMonitor?.cancel()
      let monitor = NWPathMonitor()
      monitor.pathUpdateHandler = { [weak self] path in
        guard let self = self, path.status == .satisfied else { return }
        let metered = path.isExpensive || path.isConstrained
        if self.lastMetered == metered { return }
        self.lastMetered = metered
        self.eval("window.__readlyNetwork && window.__readlyNetwork(\(metered))")
      }
      monitor.start(queue: DispatchQueue.main)
      self.pathMonitor = monitor
      invoke.resolve()
    }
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
  // TaoUIViewController 自己带 prefersStatusBarHidden / prefersHomeIndicatorAutoHidden 的 setter，直接用（KVC）；
  // 它没实现状态栏文字颜色，给这个类补上 preferredStatusBarStyle（只影响 Tauri 的主视图控制器这一个类）

  static var statusHidden = false
  static var statusDark = false
  private var styleInstalled = false

  private func installStatusBarStyle(on vc: UIViewController) {
    guard !styleInstalled else { return }
    guard let cls = NSClassFromString("TaoUIViewController"), vc.isKind(of: cls) else {
      NSLog("Readly: 主视图控制器不是 TaoUIViewController（\(NSStringFromClass(object_getClass(vc)!))），状态栏颜色不跟随主题")
      styleInstalled = true
      return
    }
    styleInstalled = true
    let style: @convention(block) (AnyObject) -> Int = { _ in
      ReadlyPlugin.statusDark ? UIStatusBarStyle.lightContent.rawValue : UIStatusBarStyle.darkContent.rawValue
    }
    let animation: @convention(block) (AnyObject) -> Int = { _ in UIStatusBarAnimation.fade.rawValue }
    class_replaceMethod(
      cls, #selector(getter: UIViewController.preferredStatusBarStyle), imp_implementationWithBlock(style), "q@:")
    class_replaceMethod(
      cls, #selector(getter: UIViewController.preferredStatusBarUpdateAnimation), imp_implementationWithBlock(animation),
      "q@:")
  }

  /// 必须在主线程调用
  private func refreshBars() {
    guard let vc = rootViewController else { return }
    installStatusBarStyle(on: vc)
    let hidden = ReadlyPlugin.statusHidden
    if vc.responds(to: NSSelectorFromString("setPrefersStatusBarHidden:")) {
      vc.setValue(hidden, forKey: "prefersStatusBarHidden")
    }
    if vc.responds(to: NSSelectorFromString("setPrefersHomeIndicatorAutoHidden:")) {
      vc.setValue(hidden, forKey: "prefersHomeIndicatorAutoHidden")
    }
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
    // 离开前台（包括拉下控制中心）时暂停音量键监听，否则在控制中心调音量会被当成翻页、还会被拽回去
    if volumeKeysOn { stopVolumeKeys() }
  }

  @objc func appDidBecomeActive() {
    if let w = wantedBrightness {
      savedBrightness = UIScreen.main.brightness
      UIScreen.main.brightness = w
    }
    if volumeKeysOn { startVolumeKeys() }
  }

  // MARK: - 音量键翻页
  // iOS 不提供音量键事件：监听系统音量变化，变化后立刻把音量调回去，并用一个看不见的系统音量控件压住音量提示。
  // 自签安装可以这么做；上架 App Store 可能会被拒。

  private var volumeKeysOn = false
  private var volumeObservation: NSKeyValueObservation?
  private var volumeView: MPVolumeView?
  private var baseVolume: Float = 0.5
  /// 正在把音量调回 baseVolume：这期间的音量变化是自己造成的，不算按键
  private var resetting = false
  /// 每次重置加一，过期的延迟回调据此作废（连按时不会互相干扰）
  private var resetSeq = 0
  /// 在这个时间之前的音量变化一律忽略（耳机插拔、蓝牙切换后音量会跳变）
  private var ignoreUntil = Date.distantPast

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

  /// 主线程调用
  private func startVolumeKeys() {
    stopVolumeKeys()
    let session = AVAudioSession.sharedInstance()
    // ambient + 混音：不打断正在播放的音乐
    try? session.setCategory(.ambient, options: [.mixWithOthers])
    try? session.setActive(true)
    // 放在屏幕内、几乎透明的 1×1 系统音量控件（放到屏幕外时 iOS 有时不会隐藏音量提示）
    let v = MPVolumeView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
    v.alpha = 0.01
    v.clipsToBounds = true
    v.isUserInteractionEnabled = false
    (webView?.window ?? keyWindow)?.addSubview(v)
    volumeView = v
    baseVolume = session.outputVolume
    // 音量在最大/最小时再按同方向就不会变化：先挪开一点
    if baseVolume >= 0.99 || baseVolume <= 0.01 {
      setSystemVolume(baseVolume >= 0.99 ? 0.9375 : 0.0625, delay: 0.15)
    }
    volumeObservation = session.observe(\.outputVolume, options: [.new]) { [weak self] _, change in
      guard let new = change.newValue else { return }
      DispatchQueue.main.async { self?.volumeChanged(new) }
    }
  }

  private func volumeChanged(_ new: Float) {
    guard volumeObservation != nil else { return }
    if Date() < ignoreUntil {
      baseVolume = new
      return
    }
    if resetting {
      if abs(new - baseVolume) < 0.001 { resetting = false }
      return
    }
    if abs(new - baseVolume) < 0.001 { return }
    // 和安卓一致：音量减 = 下一页，音量加 = 上一页
    let dir = new < baseVolume ? "next" : "prev"
    eval("window.__readlyVolumeKey && window.__readlyVolumeKey('\(dir)')")
    setSystemVolume(baseVolume, delay: 0.05)
  }

  /// 把系统音量设成 value，并把它记为基准；主线程调用
  private func setSystemVolume(_ value: Float, delay: Double) {
    baseVolume = value
    resetting = true
    resetSeq += 1
    let seq = resetSeq
    // MPVolumeView 刚加到窗口上时滑块还没准备好，稍等一下再设
    DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
      guard seq == self.resetSeq else { return }
      // 滑块还没准备好：放弃这次复位，但不能让 resetting 一直卡住（否则之后的按键全被吞掉）
      guard let slider = self.volumeSlider else {
        self.resetting = false
        // 没能复位：基准改回真实的系统音量，否则下一次按键的方向会判断错
        self.baseVolume = AVAudioSession.sharedInstance().outputVolume
        return
      }
      slider.setValue(value, animated: false)
      slider.sendActions(for: .valueChanged)
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
        if seq == self.resetSeq { self.resetting = false }
      }
    }
  }

  /// 主线程调用
  private func stopVolumeKeys() {
    volumeObservation?.invalidate()
    volumeObservation = nil
    volumeView?.removeFromSuperview()
    volumeView = nil
    resetting = false
    resetSeq += 1
  }

  /// 耳机插拔、蓝牙切换：音量会跳到新设备的音量，这次变化不算按键
  @objc func audioRouteChanged() {
    DispatchQueue.main.async {
      self.ignoreUntil = Date().addingTimeInterval(0.8)
      self.baseVolume = AVAudioSession.sharedInstance().outputVolume
    }
  }

  /// 来电、Siri 打断后音频会话会失效：结束后重新开始监听
  @objc func audioInterrupted(_ note: Notification) {
    guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
      AVAudioSession.InterruptionType(rawValue: raw) == .ended
    else { return }
    DispatchQueue.main.async {
      if self.volumeKeysOn && UIApplication.shared.applicationState == .active { self.startVolumeKeys() }
    }
  }

  // MARK: - 打开网页（应用内 Safari：OneDrive 登录时 Readly 留在前台，本机回调服务器才收得到）

  private weak var safari: SFSafariViewController?

  @objc public func openUrl(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(UrlArgs.self)
    guard let url = URL(string: args.url), let scheme = url.scheme?.lowercased(),
      scheme == "https" || scheme == "http", url.host != nil
    else {
      invoke.reject("只支持网页地址")
      return
    }
    DispatchQueue.main.async {
      let present = {
        guard let top = self.topViewController else {
          invoke.reject("没有可用的窗口")
          return
        }
        let vc = SFSafariViewController(url: url)
        vc.dismissButtonStyle = .close
        vc.delegate = self
        self.safari = vc
        top.present(vc, animated: true)
        invoke.resolve()
      }
      // 上一个应用内浏览器还开着：先关掉再开新的，免得叠两层
      if let old = self.safari, old.presentingViewController != nil {
        old.dismiss(animated: false, completion: present)
      } else {
        present()
      }
    }
  }

  /// 用户自己点“关闭”退出了应用内浏览器（例如放弃登录 OneDrive）：通知网页取消等待
  public func safariViewControllerDidFinish(_ controller: SFSafariViewController) {
    // 只认当前这个：已经被新的页面替换、或登录成功后由 bringToFront 关掉的，不算取消
    guard safari === controller else { return }
    safari = nil
    eval("window.__readlySafariClosed && window.__readlySafariClosed()")
  }

  /// 登录完成后关掉应用内浏览器，回到 Readly
  @objc public func bringToFront(_ invoke: Invoke) {
    DispatchQueue.main.async {
      self.safari?.dismiss(animated: true)
      self.safari = nil
      invoke.resolve()
    }
  }

  // MARK: - 复制文字（tauri://localhost 不是安全上下文，网页里没有 Clipboard API）

  @objc public func copyText(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(TextArgs.self)
    DispatchQueue.main.async {
      UIPasteboard.general.string = args.text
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
    let status = SecItemCopyMatching(query as CFDictionary, &out)
    if status == errSecSuccess, let data = out as? Data { return SymmetricKey(data: data) }
    // 只有确实没有密钥时才新建；其他错误（例如设备锁着暂时读不了）直接失败，不能换掉旧密钥
    guard status == errSecItemNotFound else { throw NSError(domain: "Readly.keychain", code: Int(status)) }
    let key = SymmetricKey(size: .bits256)
    let data = key.withUnsafeBytes { Data($0) }
    let add: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: ReadlyPlugin.keyService,
      kSecAttrAccount as String: ReadlyPlugin.keyAccount,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      kSecValueData as String: data,
    ]
    let added = SecItemAdd(add as CFDictionary, nil)
    if added != errSecSuccess { throw NSError(domain: "Readly.keychain", code: Int(added)) }
    return key
  }

  @objc public func protectSecret(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ValueArgs.self)
    do {
      let box = try AES.GCM.seal(Data(args.value.utf8), using: try secretKey())
      invoke.resolve(["value": box.combined?.base64EncodedString() ?? ""])
    } catch {
      NSLog("Readly 加密失败: \(error)")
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
      NSLog("Readly 解密失败: \(error)")
      invoke.resolve(["value": "\u{0}"])
    }
  }

  // MARK: - 切到后台时上传阅读记录（申请一小段后台时间，网页被挂起也能传完）

  @objc public func backgroundPut(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PutArgs.self)
    guard let url = URL(string: args.url), let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http",
      !args.auth.isEmpty, let body = Data(base64Encoded: args.body)
    else {
      invoke.resolve(["value": false])
      return
    }
    var req = URLRequest(url: url, timeoutInterval: 15)
    req.httpMethod = "PUT"
    req.setValue(args.auth, forHTTPHeaderField: "Authorization")
    req.setValue("application/gzip", forHTTPHeaderField: "Content-Type")
    // 后台任务的开始、结束都放在主线程，task 只在主线程读写
    DispatchQueue.main.async {
      var task: UIBackgroundTaskIdentifier = .invalid
      var upload: URLSessionUploadTask?
      let end = {
        upload?.cancel()
        if task != .invalid {
          UIApplication.shared.endBackgroundTask(task)
          task = .invalid
        }
      }
      task = UIApplication.shared.beginBackgroundTask(withName: "readly-sync", expirationHandler: end)
      upload = URLSession.shared.uploadTask(with: req, from: body) { _, resp, err in
        if let err = err {
          NSLog("Readly 后台上传失败: \(err)")
        } else if let http = resp as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
          NSLog("Readly 后台上传失败: HTTP \(http.statusCode)")
        }
        DispatchQueue.main.async {
          upload = nil
          end()
        }
      }
      upload?.resume()
    }
    invoke.resolve(["value": true])
  }

  // MARK: - 书籍文件夹：选一个文件夹（“文件”App 里的任意位置，包括 iCloud 云盘），记住访问授权

  private var folderInvoke: Invoke?

  /// 选择器的结果只交付一次
  private func finishFolderPick(_ value: Any?) {
    guard let invoke = folderInvoke else { return }
    folderInvoke = nil
    invoke.resolve(["value": value])
  }

  @objc public func pickFolder(_ invoke: Invoke) {
    DispatchQueue.main.async {
      // 上一次的选择还没结束：当作取消，免得那边永远等着
      self.finishFolderPick(nil)
      guard let top = self.topViewController else {
        invoke.reject("没有可用的窗口")
        return
      }
      self.folderInvoke = invoke
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.folder])
      picker.delegate = self
      picker.allowsMultipleSelection = false
      // 全屏弹出：卡片样式下拉关闭时有的系统版本不回调“取消”
      picker.modalPresentationStyle = .fullScreen
      picker.presentationController?.delegate = self
      top.present(picker, animated: true)
    }
  }

  /// 前端存的 uri：ios-bookmark:<base64 书签>
  private func resolveFolder(_ uri: String) throws -> URL {
    let prefix = "ios-bookmark:"
    guard uri.hasPrefix(prefix), let data = Data(base64Encoded: String(uri.dropFirst(prefix.count))) else {
      throw NSError(domain: "Readly", code: 2, userInfo: [NSLocalizedDescriptionKey: "文件夹授权无效，请重新添加"])
    }
    var stale = false
    return try URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
  }

  private func canonicalPath(_ url: URL) -> String {
    url.resolvingSymlinksInPath().standardizedFileURL.path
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
        let keys: [URLResourceKey] = [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey]
        let fm = FileManager.default
        let rootPath = self.canonicalPath(root)
        // 不用 .skipsHiddenFiles：iCloud 里还没下载的书是隐藏的占位文件（.书名.epub.icloud），要自己处理
        if let en = fm.enumerator(at: root, includingPropertiesForKeys: keys, options: []) {
          for case let url as URL in en {
            let v = try? url.resourceValues(forKeys: Set(keys))
            let isDir = v?.isDirectory == true
            let rawName = url.lastPathComponent
            if rawName.hasPrefix(".") {
              if isDir {
                en.skipDescendants()
              } else if rawName.hasSuffix(".icloud") {
                // 先让系统下载，下次扫描时再导入
                let real = String(rawName.dropFirst().dropLast(".icloud".count)).lowercased()
                if real.hasSuffix(".epub") || real.hasSuffix(".txt") { try? fm.startDownloadingUbiquitousItem(at: url) }
              }
              continue
            }
            if isDir {
              if en.level > 6 { en.skipDescendants() }
              continue
            }
            let lower = rawName.lowercased()
            guard lower.hasSuffix(".epub") || lower.hasSuffix(".txt") else { continue }
            var rel = self.canonicalPath(url)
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
        let out = dir.appendingPathComponent("\(UUID().uuidString)-\(safe)")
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

extension ReadlyPlugin: UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard folderInvoke != nil else { return }
    guard let url = urls.first else {
      finishFolderPick(nil)
      return
    }
    let ok = url.startAccessingSecurityScopedResource()
    defer { if ok { url.stopAccessingSecurityScopedResource() } }
    do {
      let data = try url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
      finishFolderPick(["uri": "ios-bookmark:" + data.base64EncodedString(), "name": url.lastPathComponent])
    } catch {
      let invoke = folderInvoke
      folderInvoke = nil
      invoke?.reject("无法记住这个文件夹：\(error.localizedDescription)")
    }
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finishFolderPick(nil)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finishFolderPick(nil)
  }
}

@_cdecl("init_plugin_readly_ios")
public func initPlugin() -> Plugin {
  return ReadlyPlugin()
}
