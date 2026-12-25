// Garden Gate: 메뉴 막대 앱(Dock에 안 보임). Garden.app/Contents/Library/LoginItems/Garden Gate.app 에 들어가 macOS 로그인 항목으로 늘 켜진다.
// 2026-11-24 사용자 결정: Garden 문이 맨 위에서 맥 앱과 폰을 둘 다 받고(늘 켜짐), Garden 앱은 켤 때만. 메뉴 막대 아이콘도 문의 것으로.
// 하는 일
//   1. Garden 문(remote/agent.js, Garden 실행 파일을 Node로)을 띄우고 지킨다. 죽으면 다시 켠다(1분에 5번 넘게 죽으면 1분 쉰다)
//   2. 문의 제어 소켓(userData/remote/agent.sock)에 붙어 상태를 받는다
//   3. 메뉴 막대 아이콘(앱이 켜져 있으면 앱이 보낸 Claude 현황 글)과 누르면 뜨는 Garden 모양 패널(panel.html): Claude 현황·외부 기기 연결(켜고 끄기·새 기기)·Garden 열기
//      자주 안 쓰는 것(기기 관리·보일 시스템·접속 기록·Garden Gate)은 따로 뜨는 설정 창(같은 panel.html#settings)
//   4. 아이콘 위치를 문을 거쳐 앱에 알린다(앱이 그 아래에 말풍선을 띄운다)
//   5. 맥 상태(덮개·배터리·열·저전력 모드·인터넷 연결)를 문에 알린다(5-2: 문이 열 안전장치를 판단하고 외부 기기에 보여 준다)
// 빌드: scripts/package.js(swiftc). 시험할 때는 GARDEN_GATE_USERDATA·GARDEN_GATE_EXE·GARDEN_GATE_AGENT·GARDEN_GATE_PANEL로 경로를 바꾼다
import AppKit
import CoreLocation
import CoreWLAN
import IOKit
import IOKit.ps
import LocalAuthentication
import Network
import SystemConfiguration
import WebKit

let fm = FileManager.default
let env = ProcessInfo.processInfo.environment
// Garden Gate.app → LoginItems → Library → Contents → Garden.app
let gardenURL = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
let exePath = env["GARDEN_GATE_EXE"] ?? gardenURL.appendingPathComponent("Contents/MacOS/Garden").path
let agentPath = env["GARDEN_GATE_AGENT"] ?? gardenURL.appendingPathComponent("Contents/Resources/app/src/remote/agent.js").path
let userData = env["GARDEN_GATE_USERDATA"] ?? fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/dashboard-shell").path
let remoteDir = (userData as NSString).appendingPathComponent("remote")
let sockPath = (remoteDir as NSString).appendingPathComponent("agent.sock")
let logPath = (remoteDir as NSString).appendingPathComponent("agent.log")
let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
let debug = env["GARDEN_GATE_DEBUG"] != nil // 시험할 때: 패널과 주고받는 것을 기록
let panelPath = env["GARDEN_GATE_PANEL"] ?? gardenURL.appendingPathComponent("Contents/Resources/app/src/gate/panel.html").path

// ---------- 1. 문 띄우고 지키기 ----------
final class Door {
  private var proc: Process?
  private var starts: [Date] = []
  var quitting = false

  func start() {
    guard !quitting, proc == nil else { return }
    try? fm.createDirectory(atPath: remoteDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    if let size = (try? fm.attributesOfItem(atPath: logPath))?[.size] as? Int, size > 1 << 20 { try? fm.removeItem(atPath: logPath) }
    if !fm.fileExists(atPath: logPath) { fm.createFile(atPath: logPath, contents: nil, attributes: [.posixPermissions: 0o600]) }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: exePath)
    p.arguments = [agentPath, userData]
    var e = env
    e["ELECTRON_RUN_AS_NODE"] = "1"
    p.environment = e
    p.currentDirectoryURL = URL(fileURLWithPath: remoteDir)
    if let h = FileHandle(forWritingAtPath: logPath) { h.seekToEndOfFile(); p.standardOutput = h; p.standardError = h }
    p.terminationHandler = { [weak self] _ in DispatchQueue.main.async { self?.exited() } }
    do {
      try p.run()
      proc = p
      starts.append(Date())
    } catch {
      NSLog("Garden Gate: 문을 띄우지 못함 \(error)")
      DispatchQueue.main.asyncAfter(deadline: .now() + 10) { self.start() }
    }
  }
  private func exited() {
    proc = nil
    guard !quitting else { return }
    starts = starts.filter { $0.timeIntervalSinceNow > -60 }
    DispatchQueue.main.asyncAfter(deadline: .now() + (starts.count >= 5 ? 60 : 1.5)) { self.start() }
  }
  // 다시 켜기: 끝내면 exited()가 다시 띄운다
  func restart() { if let p = proc, p.isRunning { p.terminate() } else { start() } }
  func stop() {
    quitting = true
    guard let p = proc, p.isRunning else { return }
    p.terminate()
    let t0 = Date()
    while p.isRunning && Date().timeIntervalSince(t0) < 5 { usleep(100_000) }
    if p.isRunning { kill(p.processIdentifier, SIGKILL) }
  }
}

// ---------- 2. 문의 제어 소켓 (줄마다 JSON: 요청 {id,m,a} → 답 {id,r|e}, 알림 {ev,d}) ----------
final class Link {
  private var fd: Int32 = -1
  private var seq = 0
  private var waits: [Int: (Any?) -> Void] = [:]
  private let readQ = DispatchQueue(label: "gate.read")
  var onConnect: () -> Void = {}
  var onDisconnect: () -> Void = {}
  var onEvent: (String, Any?) -> Void = { _, _ in }
  var connected: Bool { fd >= 0 }

  func connect() {
    readQ.async {
      let s = socket(AF_UNIX, SOCK_STREAM, 0)
      var addr = sockaddr_un()
      addr.sun_family = sa_family_t(AF_UNIX)
      let ok = withUnsafeMutablePointer(to: &addr.sun_path) { ptr -> Bool in
        let cap = MemoryLayout.size(ofValue: ptr.pointee)
        return sockPath.withCString { cs in
          guard strlen(cs) < cap else { return false }
          strncpy(UnsafeMutableRawPointer(ptr).assumingMemoryBound(to: CChar.self), cs, cap)
          return true
        }
      }
      let len = socklen_t(MemoryLayout<sockaddr_un>.size)
      let r = ok ? withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(s, $0, len) } } : -1
      if r != 0 {
        close(s)
        self.readQ.asyncAfter(deadline: .now() + 1) { self.connect() } // 문이 켜지는 중일 수 있다
        return
      }
      DispatchQueue.main.sync { self.fd = s; self.onConnect() }
      var buf = Data()
      var chunk = [UInt8](repeating: 0, count: 65536)
      while true {
        let n = read(s, &chunk, chunk.count)
        if n <= 0 { break }
        buf.append(chunk, count: n)
        while let i = buf.firstIndex(of: 0x0A) {
          let line = buf.subdata(in: buf.startIndex..<i)
          buf.removeSubrange(buf.startIndex...i)
          guard let msg = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { continue }
          DispatchQueue.main.async { self.handle(msg) }
        }
      }
      close(s)
      DispatchQueue.main.async {
        self.fd = -1
        for w in self.waits.values { w(nil) }
        self.waits.removeAll()
        self.onDisconnect()
      }
      self.readQ.asyncAfter(deadline: .now() + 2) { self.connect() }
    }
  }
  private func handle(_ msg: [String: Any]) {
    if let id = msg["id"] as? Int, let w = waits.removeValue(forKey: id) { w(msg["r"]) }
    else if let ev = msg["ev"] as? String { onEvent(ev, msg["d"]) }
  }
  // 메인 스레드에서만 부른다
  func call(_ m: String, _ a: [Any] = [], _ done: ((Any?) -> Void)? = nil) {
    guard fd >= 0 else { done?(nil); return }
    seq += 1
    if let done = done { waits[seq] = done }
    guard var data = try? JSONSerialization.data(withJSONObject: ["id": seq, "m": m, "a": a]) else { return }
    data.append(0x0A)
    let s = fd
    data.withUnsafeBytes { p in _ = write(s, p.baseAddress, data.count) }
  }
}

// ---------- 5. 맥 상태 ----------
// Wi-Fi 이름을 읽으려면 위치 접근 허락이 필요하다(macOS). 처음 한 번만 묻고, 허락이 바뀌면 알린다. 위치는 읽지 않는다
final class LocAuth: NSObject, CLLocationManagerDelegate {
  private let m = CLLocationManager()
  private let changed: () -> Void
  init(_ changed: @escaping () -> Void) {
    self.changed = changed
    super.init()
    m.delegate = self
    if m.authorizationStatus == .notDetermined { m.requestWhenInUseAuthorization() }
  }
  func locationManagerDidChangeAuthorization(_ m: CLLocationManager) { changed() }
}
// 열·저전력 모드·배터리·덮개는 macOS가 바뀔 때 알려 주고, 사람이 쓰는 중(입력)은 30초마다 본다. 바뀐 것만 넘긴다
final class MacWatch {
  var onChange: (([String: Any]) -> Void)?
  private var last = ""
  private var timer: Timer?
  private var psSource: CFRunLoopSource?
  private var lidPort: IONotificationPortRef?
  private var lidNote: io_object_t = 0
  private var pathMon: NWPathMonitor?
  private var loc: LocAuth?
  static var path: NWPath? // 메인 스레드에서만
  func start() {
    NotificationCenter.default.addObserver(forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: .main) { [weak self] _ in self?.check() }
    NotificationCenter.default.addObserver(forName: .NSProcessInfoPowerStateDidChange, object: nil, queue: .main) { [weak self] _ in self?.check() }
    // 사람이 돌아오면(화면이 깨어남·잠금 풀림) 30초를 기다리지 않고 바로
    for n in [NSWorkspace.screensDidWakeNotification, NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidBecomeActiveNotification] {
      NSWorkspace.shared.notificationCenter.addObserver(forName: n, object: nil, queue: .main) { [weak self] _ in self?.check() }
    }
    // 외부 모니터를 꽂거나 빼면(덮개를 닫은 채 선을 빼고 나가는 때) 바로
    NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in self?.check() }
    for n in ["com.apple.screenIsLocked", "com.apple.screenIsUnlocked"] {
      DistributedNotificationCenter.default().addObserver(forName: Notification.Name(n), object: nil, queue: .main) { [weak self] _ in DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self?.check() } }
    }
    let me = Unmanaged.passUnretained(self).toOpaque()
    if let src = IOPSNotificationCreateRunLoopSource({ ctx in
      guard let ctx = ctx else { return }
      Unmanaged<MacWatch>.fromOpaque(ctx).takeUnretainedValue().check()
    }, me)?.takeRetainedValue() {
      CFRunLoopAddSource(CFRunLoopGetMain(), src, .defaultMode)
      psSource = src
    }
    // 덮개: 닫고 여는 순간 IOPMrootDomain이 보내는 신호(kIOPMMessageClamshellStateChange)로 바로 본다(2026-11-28 사용자 피드백:
    // 덮개를 닫아도 폰에 '덮개 열림'. 예전엔 30초 확인과 화면이 꺼질 때만 봤는데, Amphetamine 닫힌 디스플레이 모드에서는 화면이 꺼지지
    // 않을 때가 있고 메뉴 막대 앱의 타이머는 macOS가 늦출 수 있다. 신호가 바로 오는 것은 이 맥에서 확인)
    let root = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    if root != 0 {
      if let port = IONotificationPortCreate(kIOMainPortDefault) {
        IONotificationPortSetDispatchQueue(port, DispatchQueue.main)
        IOServiceAddInterestNotification(port, root, kIOGeneralInterest, { ctx, _, type, _ in
          guard let ctx = ctx, type == 0xe0034100 else { return } // iokit_family_msg(sub_iokit_powermanagement, 0x100)
          Unmanaged<MacWatch>.fromOpaque(ctx).takeUnretainedValue().check()
        }, me, &lidNote)
        lidPort = port
      }
      IOObjectRelease(root)
    }
    // 인터넷 연결(유선·Wi-Fi·핫스팟)이 바뀌면 바로. Wi-Fi 이름은 macOS가 위치 정보로 봐서 Garden Gate에 위치 접근을 허락해야 읽힌다
    // (2026-11-28 사용자 요청: 폰의 맥 상태에 어느 인터넷에 붙어 있는지. 위치 자체는 읽지 않는다). 허락이 바뀌면 다시 보낸다
    let pm = NWPathMonitor()
    pm.pathUpdateHandler = { [weak self] p in MacWatch.path = p; self?.check() }
    pm.start(queue: .main)
    pathMon = pm
    loc = LocAuth { [weak self] in self?.check() }
    let t = Timer(timeInterval: 30, repeats: true) { [weak self] _ in self?.check() }
    t.tolerance = 10
    RunLoop.main.add(t, forMode: .common)
    timer = t
  }
  func resend() { last = ""; check() }
  func check() {
    let d = MacWatch.snapshot()
    MacWatch.darkenIfClosed(d)
    let key = String(describing: d.sorted { $0.key < $1.key })
    guard key != last else { return }
    last = key
    onChange?(d)
  }
  static func snapshot() -> [String: Any] {
    var d: [String: Any] = [:]
    switch ProcessInfo.processInfo.thermalState {
    case .nominal: d["thermal"] = "nominal"
    case .fair: d["thermal"] = "fair"
    case .serious: d["thermal"] = "serious"
    case .critical: d["thermal"] = "critical"
    @unknown default: d["thermal"] = "nominal"
    }
    d["lowPower"] = ProcessInfo.processInfo.isLowPowerModeEnabled
    // 사람이 지금 맥을 쓰는 중: 마지막 키·마우스 입력이 5분 안이고 화면이 잠겨 있지 않다. 덮개를 닫고 외부 모니터로 쓰는 때가 있어
    // 덮개만으로는 나누지 않지만, 덮개가 닫혔는데 외부 화면이 없으면 쓸 수 없다(2026-11-28 사용자 피드백: 모니터 선을 빼고 들고 나간
    // 직후 폰에 '맥을 쓰는 중 · 외부 모니터로 쓰고 있어요'. 마지막 입력이 5분 안이라서였다. 그동안 절약 모드·열 안전장치도 늦게 걸린다)
    var lidClosed = false
    let root = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    if root != 0 {
      if let v = IORegistryEntryCreateCFProperty(root, "AppleClamshellState" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? Bool { d["lid"] = v ? "closed" : "open"; lidClosed = v }
      IOObjectRelease(root)
    }
    d["active"] = idleSeconds() < 300 && !screenLocked() && !(lidClosed && externalDisplays() == 0)
    // 배터리 온도(°C, AppleSmartBattery Temperature = 0.01°C 단위, 권한 없이 읽힌다). CPU 온도는 macOS가 공개로 알려 주지 않는다
    let bat = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSmartBattery"))
    if bat != 0 {
      if let t = IORegistryEntryCreateCFProperty(bat, "Temperature" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? NSNumber, t.doubleValue > 0 { d["batteryTemp"] = Int((t.doubleValue / 100).rounded()) }
      IOObjectRelease(bat)
    }
    if let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(), let list = IOPSCopyPowerSourcesList(info)?.takeRetainedValue() as? [CFTypeRef] {
      for ps in list {
        guard let desc = IOPSGetPowerSourceDescription(info, ps)?.takeUnretainedValue() as? [String: Any],
              desc[kIOPSTypeKey] as? String == kIOPSInternalBatteryType else { continue }
        let cur = desc[kIOPSCurrentCapacityKey] as? Int ?? 0, mx = desc[kIOPSMaxCapacityKey] as? Int ?? 100
        d["battery"] = ["pct": mx > 0 ? Int((Double(cur) * 100 / Double(mx)).rounded()) : cur,
                        "charging": desc[kIOPSIsChargingKey] as? Bool ?? false,
                        "ac": (desc[kIOPSPowerSourceStateKey] as? String) == kIOPSACPowerValue]
      }
    }
    if let p = path { d["net"] = netInfo(p) }
    return d
  }
  // 지금 인터넷이 나가는 연결: kind = wifi·ethernet·cellular·none, name = Wi-Fi 이름(위치 접근을 허락했을 때만)·유선 어댑터 이름,
  // hotspot = iPhone 개인용 핫스팟(Wi-Fi·USB). macOS가 핫스팟을 '비싼 연결'(isExpensive)로 표시한다
  static func netInfo(_ p: NWPath) -> [String: Any] {
    guard p.status == .satisfied, let i = p.availableInterfaces.first(where: { $0.type == .wifi || $0.type == .wiredEthernet || $0.type == .cellular }) else { return ["kind": "none"] }
    var n: [String: Any] = ["kind": i.type == .wifi ? "wifi" : i.type == .wiredEthernet ? "ethernet" : "cellular"]
    if p.isExpensive { n["hotspot"] = true }
    if i.type == .wifi {
      if let s = CWWiFiClient.shared().interface(withName: i.name)?.ssid(), !s.isEmpty { n["name"] = s }
    } else if let all = SCNetworkInterfaceCopyAll() as? [SCNetworkInterface],
              let sc = all.first(where: { (SCNetworkInterfaceGetBSDName($0) as String?) == i.name }),
              let nm = SCNetworkInterfaceGetLocalizedDisplayName(sc) as String? { n["name"] = nm }
    return n
  }
  // 마지막 키·마우스 입력 뒤 초(IOHIDSystem HIDIdleTime, 권한 없이 읽힌다)
  static func idleSeconds() -> Double {
    var it: io_iterator_t = 0
    guard IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"), &it) == KERN_SUCCESS else { return 0 }
    defer { IOObjectRelease(it) }
    let e = IOIteratorNext(it)
    guard e != 0 else { return 0 }
    defer { IOObjectRelease(e) }
    if let v = IORegistryEntryCreateCFProperty(e, "HIDIdleTime" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? NSNumber { return v.doubleValue / 1e9 }
    return 0
  }
  // 덮개가 닫혔는데 외부 화면이 없고 내장 화면이 켜져 있으면 화면만 끈다(맥은 그대로 돈다). Amphetamine 닫힌 디스플레이 모드에서는
  // 덮개를 닫아도 내장 화면이 밝은 채 남았다(2026-11-28 사용자 확인: 틈으로 빛이 샜고 '화면 꺼짐' 기록이 없었다. 배터리·열).
  // 닫힌 덮개 안의 화면은 볼 수 없으니 늘 끈다. 열면 macOS가 다시 켠다
  static func darkenIfClosed(_ d: [String: Any]) {
    guard d["lid"] as? String == "closed", externalDisplays() == 0, builtinAwake() else { return }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/pmset")
    p.arguments = ["displaysleepnow"]
    try? p.run()
  }
  static func builtinAwake() -> Bool {
    var ids = [CGDirectDisplayID](repeating: 0, count: 16)
    var n: UInt32 = 0
    guard CGGetOnlineDisplayList(16, &ids, &n) == .success else { return false }
    return ids.prefix(Int(n)).contains { CGDisplayIsBuiltin($0) != 0 && CGDisplayIsAsleep($0) == 0 }
  }
  // 연결된 외부 화면 수(내장 화면 빼고)
  static func externalDisplays() -> Int {
    var ids = [CGDirectDisplayID](repeating: 0, count: 16)
    var n: UInt32 = 0
    guard CGGetOnlineDisplayList(16, &ids, &n) == .success else { return 0 }
    return ids.prefix(Int(n)).filter { CGDisplayIsBuiltin($0) == 0 }.count
  }
  static func screenLocked() -> Bool {
    guard let d = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    if let b = d["CGSSessionScreenIsLocked"] as? Bool { return b }
    return (d["CGSSessionScreenIsLocked"] as? Int ?? 0) != 0
  }
}

// ---------- 3·4. 메뉴 막대 아이콘 + 패널 ----------
// 아이콘을 누르면 macOS 기본 메뉴 대신 Garden 모양 패널(panel.html, WKWebView)이 뜬다(2026-11-24 사용자 요청: 기본 메뉴가 밋밋했다).
// 패널은 열 때 만들고 닫은 뒤 30초가 지나면 내린다(평소 메모리를 늘리지 않게)
final class PanelWindow: NSPanel { override var canBecomeKey: Bool { true } }

final class Gate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandlerWithReply {
  let door = Door()
  let link = Link()
  let macWatch = MacWatch()
  var item: NSStatusItem!
  var tray: [String: Any]? = nil   // 앱이 보낸 Claude 현황(앱이 꺼지면 nil)
  var state: [String: Any] = [:]   // 문의 상태
  var lastFrame = ""
  var panel: PanelWindow?
  var web: WKWebView?
  var shown = false
  var authing = false              // 지문 확인 창이 떠 있는 동안은 바깥 클릭으로 닫지 않는다
  var dropTimer: Timer?
  var clickMonitor: Any?
  var settingsWin: NSWindow?        // 설정 창(열 때 만들고 닫으면 내린다)
  var settingsWeb: WKWebView?
  let W: CGFloat = 384             // 패널 356 + 그림자 여백

  func applicationDidFinishLaunching(_ n: Notification) {
    item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    item.button?.image = icon(false)
    item.button?.imagePosition = .imageLeft
    item.button?.toolTip = "Garden Gate"
    item.button?.font = NSFont.monospacedDigitSystemFont(ofSize: NSFont.systemFontSize, weight: .regular)
    item.button?.target = self
    item.button?.action = #selector(toggle)
    item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
    link.onConnect = { [weak self] in self?.connected() }
    link.onDisconnect = { [weak self] in
      self?.tray = nil; self?.state = [:]; self?.draw()
      self?.webs.forEach { $0.evaluateJavaScript("window.gateDisconnected && gateDisconnected()") }
    }
    link.onEvent = { [weak self] ev, d in self?.event(ev, d) }
    makeMainMenu()
    macWatch.onChange = { [weak self] d in if self?.link.connected == true { self?.link.call("mac", [d]) } }
    macWatch.start()
    door.start()
    link.connect()
    // 아이콘 자리가 바뀌면(다른 메뉴 막대 아이콘이 생기거나 화면이 바뀌면) 앱에 알린다(말풍선)
    NotificationCenter.default.addObserver(forName: NSWindow.didMoveNotification, object: item.button?.window, queue: .main) { [weak self] _ in self?.sendFrame() }
    NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in self?.sendFrame() }
  }
  func applicationWillTerminate(_ n: Notification) { door.stop() }

  func icon(_ wait: Bool) -> NSImage? {
    let i = Bundle.main.image(forResource: wait ? "trayWaitTemplate" : "trayTemplate")
    i?.isTemplate = true
    return i
  }
  func connected() {
    link.call("hello", ["gate", build])
    macWatch.resend() // 문이 새로 켜졌으면 맥 상태를 처음부터
    link.call("trayGet") { [weak self] r in self?.tray = r as? [String: Any]; self?.draw() }
    refresh()
    lastFrame = ""
    sendFrame()
    if shown { web?.evaluateJavaScript("window.gateOpened && gateOpened()") }
    settingsWeb?.evaluateJavaScript("window.gateEvent && gateEvent('state', null)")
    if debug, let t = env["GARDEN_GATE_START_SETTINGS"], settingsWin == nil { openSettings(t) } // 시험: 설정 창을 바로 띄운다
  }
  var webs: [WKWebView] { [web, settingsWeb].compactMap { $0 } }
  var settingsShown: Bool { settingsWin?.isVisible == true && settingsWin?.isMiniaturized == false }
  func refresh() { link.call("state") { [weak self] r in if let s = r as? [String: Any] { self?.state = s } } }
  func event(_ ev: String, _ d: Any?) {
    switch ev {
    case "tray": tray = d as? [String: Any]; draw()
    case "gate-quit": NSApp.terminate(nil) // 새 버전: 앱이 곧 새 Garden Gate를 띄운다
    case "gate-open": open()              // 앱의 ⌘K '외부 기기 연결'
    default: refresh()
    }
    toPanel(ev, d)
  }
  func toPanel(_ ev: String, _ d: Any?) {
    let evJ = json(ev), dJ = json(d ?? NSNull())
    webs.forEach { $0.evaluateJavaScript("window.gateEvent && gateEvent(\(evJ), \(dJ))") }
  }
  func json(_ v: Any) -> String {
    if let s = v as? String, let d = try? JSONSerialization.data(withJSONObject: [s], options: [.fragmentsAllowed]), let t = String(data: d, encoding: .utf8) { return String(t.dropFirst().dropLast()) }
    if JSONSerialization.isValidJSONObject(v), let d = try? JSONSerialization.data(withJSONObject: v), let t = String(data: d, encoding: .utf8) { return t }
    return "null"
  }
  func draw() {
    let wait = (tray?["wait"] as? Bool) ?? false
    item.button?.image = icon(wait)
    let t = (tray?["title"] as? String) ?? ""
    item.button?.title = t.isEmpty ? "" : " " + t
  }
  func sendFrame() {
    guard let w = item.button?.window, let primary = NSScreen.screens.first else { return }
    let f = w.frame // 왼쪽 아래 기준 → 앱(Electron)은 왼쪽 위 기준
    let x = Int(f.origin.x), y = Int(primary.frame.height - f.origin.y - f.height), wd = Int(f.width), h = Int(f.height)
    let key = "\(x),\(y),\(wd),\(h)"
    guard key != lastFrame, link.connected else { return }
    lastFrame = key
    link.call("gateFrame", [["x": x, "y": y, "width": wd, "height": h]])
  }

  // ---------- 패널 ----------
  // 왼쪽 클릭 = 패널, 오른쪽 클릭(⌃클릭) = 설정 창(2026-11-24 사용자 결정: 보통 메뉴 막대 앱처럼, 패널은 핵심만)
  @objc func toggle() {
    let e = NSApp.currentEvent
    if e?.type == .rightMouseUp || e?.modifierFlags.contains(.control) == true { openSettings(nil); return }
    shown ? close() : open()
  }
  func open() {
    dropTimer?.invalidate()
    shown = true
    item.button?.highlight(true)
    if panel == nil { makePanel() } else { web?.evaluateJavaScript("window.gateOpened && gateOpened()") } // 그린 뒤 size로 알려 오면 띄운다
    if clickMonitor == nil {
      clickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
        guard let self = self, !self.authing else { return }
        self.close() // 다른 앱을 누르면 닫는다
      }
    }
  }
  func close() {
    shown = false
    item.button?.highlight(false)
    panel?.orderOut(nil)
    if let m = clickMonitor { NSEvent.removeMonitor(m); clickMonitor = nil }
    dropTimer?.invalidate()
    dropTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: false) { [weak self] _ in self?.drop() }
  }
  func drop() {
    guard !shown else { return }
    web?.configuration.userContentController.removeAllScriptMessageHandlers()
    panel?.contentView = nil
    web = nil
    panel = nil
  }
  func makePanel() {
    let cfg = WKWebViewConfiguration()
    cfg.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "gate")
    let w = WKWebView(frame: NSRect(x: 0, y: 0, width: W, height: 200), configuration: cfg)
    w.setValue(false, forKey: "drawsBackground")
    let p = PanelWindow(contentRect: NSRect(x: 0, y: 0, width: W, height: 200), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    p.isFloatingPanel = true
    p.level = .popUpMenu
    p.backgroundColor = .clear
    p.isOpaque = false
    p.hasShadow = false // 그림자는 패널 HTML이 그린다
    p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
    p.contentView = w
    panel = p
    web = w
    let url = URL(fileURLWithPath: panelPath)
    w.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
  }
  // 패널이 다 그린 높이를 알려 오면 아이콘 바로 아래(오른쪽 끝을 아이콘에 맞춰)에 띄운다
  func place(_ height: CGFloat) {
    guard shown, let p = panel else { return }
    let bw = item.button?.window
    let screen = bw?.screen ?? NSScreen.main ?? NSScreen.screens[0]
    let vis = screen.visibleFrame
    let h = min(height, vis.height - 8)
    let anchor = bw?.frame ?? NSRect(x: vis.maxX - 40, y: vis.maxY, width: 30, height: 0)
    var x = anchor.maxX - W + 14
    x = max(vis.minX, min(x, vis.maxX - W))
    let top = min(anchor.minY, vis.maxY)
    p.setFrame(NSRect(x: x, y: top - h, width: W, height: h), display: true)
    if debug { NSLog("Garden Gate 패널 자리 x=%d y=%d h=%d", Int(x), Int(top - h), Int(h)) }
    if debug, let shot = env["GARDEN_GATE_SHOT"] { // 시험: 패널을 그림 파일로(screencapture 권한 없이 실제 WebKit 화면 확인)
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
        self?.web?.takeSnapshot(with: nil) { img, _ in
          guard let img = img, let t = img.tiffRepresentation, let r = NSBitmapImageRep(data: t), let png = r.representation(using: .png, properties: [:]) else { return }
          try? png.write(to: URL(fileURLWithPath: shot))
        }
      }
    }
    if !p.isVisible { p.makeKeyAndOrderFront(nil) }
    p.makeFirstResponder(web)
  }

  // 패널(JS) → Gate. 답은 Promise로 돌아간다
  func userContentController(_ uc: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
    guard let body = message.body as? [String: Any], let m = body["m"] as? String else { replyHandler(nil, nil); return }
    let a = body["a"] as? [Any] ?? []
    let fromSettings = message.webView != nil && message.webView === settingsWeb
    if debug { NSLog("Garden Gate 패널 → %@ %@", m, m == "size" ? "\(a.first ?? "")" : "") }
    let reply: (Any?) -> Void = { r in replyHandler((r is NSNull) ? nil : r, nil) }
    switch m {
    case "size": if !fromSettings, let h = a.first as? Double { place(CGFloat(h)) }; reply(true)
    case "close": if fromSettings { settingsWin?.close() } else { close() }; reply(true)
    case "openSettings": openSettings(a.first as? String); reply(true)
    case "info": reply(["build": build])
    case "jslog": NSLog("Garden Gate 패널 오류: %@", a.first as? String ?? ""); reply(true)
    case "openGarden": openGarden(); close(); reply(true)
    case "copy":
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(a.first as? String ?? "", forType: .string)
      reply(true)
    case "restart": door.restart(); reply(true)
    case "go": // Claude 줄: 그 시스템으로. 앱이 꺼져 있으면 문이 기억해 두고(켜진 앱이 takeGo로 가져간다) 앱을 연다
      // 앱이 켜져 있는지는 문의 답으로 본다(Gate의 state는 앱이 꺼진 뒤에도 잠시 '켜짐'으로 남아 있어 Garden이 안 열렸다, 2026-11-24 사용자 피드백)
      link.call("go", a) { [weak self] r in if (r as? Bool) != true { self?.openGarden() } }
      close(); reply(true)
    case "phoneOn": // 접근을 넓히는 일: 맥 주인 확인(지문 → 워치 → 맥 암호, docs/remote-access.md)
      auth("외부 기기 연결 켜기") { ok, why in
        if ok { self.link.call("phoneOn") { r in self.refresh(); reply(r) } } else { reply(["ok": false, "why": why]) }
      }
    case "pairOpen": // 새 기기 연결: 숫자 6자리를 띄우기 전에 맥 주인 확인(그 숫자를 넣으면 바로 연결되므로)
      auth("새 기기 연결") { ok, why in
        if ok { self.link.call("pairOpen") { r in self.refresh(); reply(r) } } else { reply(["ok": false, "why": why]) }
      }
    default: link.call(m, a) { r in if debug { NSLog("Garden Gate 문 답 ← %@ %@", m, String(describing: type(of: r))) }; reply(r) } // 나머지는 문으로
    }
  }
  func auth(_ reason: String, _ done: @escaping (Bool, String) -> Void) {
    let ctx = LAContext()
    var e: NSError?
    guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &e) else { done(false, "이 맥에서 지문·워치·암호 확인을 쓸 수 없어요"); return }
    authing = true
    ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
      DispatchQueue.main.async {
        self.authing = false
        if self.shown { self.panel?.makeKeyAndOrderFront(nil) }
        if self.settingsShown { self.settingsWin?.makeKeyAndOrderFront(nil) }
        done(ok, "")
      }
    }
  }
  func openGarden() { NSWorkspace.shared.openApplication(at: gardenURL, configuration: NSWorkspace.OpenConfiguration()) { _, _ in } }

  // ---------- 설정 창 ----------
  // 2026-11-24 사용자 결정: 접속 기록 같은 것은 패널 안에서 펼치지 않고, 앱들의 설정 창처럼 따로 띄운다. 패널은 자주 쓰는 것만
  func activate() { if #available(macOS 14, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) } }
  func openSettings(_ tab: String?) {
    close()
    if let w = settingsWin {
      if let t = tab { settingsWeb?.evaluateJavaScript("window.gateTab && gateTab(\(json(t)))") }
      activate(); w.makeKeyAndOrderFront(nil)
      return
    }
    let cfg = WKWebViewConfiguration()
    cfg.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "gate")
    let size = NSRect(x: 0, y: 0, width: 640, height: 580)
    let w = WKWebView(frame: size, configuration: cfg)
    let win = NSWindow(contentRect: size, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    win.title = "Garden Gate 설정"
    win.isReleasedWhenClosed = false
    win.minSize = NSSize(width: 560, height: 420)
    win.contentView = w
    win.delegate = self
    win.center()
    win.setFrameAutosaveName("GardenGateSettings")
    settingsWin = win
    settingsWeb = w
    var c = URLComponents(url: URL(fileURLWithPath: panelPath), resolvingAgainstBaseURL: false)!
    c.fragment = "settings:" + (tab ?? "devices")
    w.loadFileURL(c.url!, allowingReadAccessTo: URL(fileURLWithPath: panelPath).deletingLastPathComponent())
    activate()
    win.makeKeyAndOrderFront(nil)
    if debug, let shot = env["GARDEN_GATE_SHOT"] { // 시험: 설정 창의 칸마다 그림 파일로(<shot>-settings-<칸>.png)
      let wait = Double(env["GARDEN_GATE_SHOT_DELAY"] ?? "") ?? 1.2
      for (i, t) in ["devices", "systems", "share", "log", "gate"].enumerated() {
        DispatchQueue.main.asyncAfter(deadline: .now() + wait + Double(i) * 0.8) { [weak self] in
          self?.settingsWeb?.evaluateJavaScript("gateTab('\(t)')")
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            self?.settingsWeb?.takeSnapshot(with: nil) { img, _ in
              guard let img = img, let d = img.tiffRepresentation, let r = NSBitmapImageRep(data: d), let png = r.representation(using: .png, properties: [:]) else { return }
              try? png.write(to: URL(fileURLWithPath: shot.replacingOccurrences(of: ".png", with: "-settings-\(t).png")))
            }
          }
        }
      }
    }
  }
  func windowWillClose(_ n: Notification) {
    guard (n.object as? NSWindow) === settingsWin else { return }
    settingsWeb?.configuration.userContentController.removeAllScriptMessageHandlers()
    settingsWin?.contentView = nil
    settingsWeb = nil
    DispatchQueue.main.async { self.settingsWin = nil }
  }
  // 메뉴 막대 앱이라 메뉴는 보이지 않지만, 설정 창에서 ⌘W·복사·전체 선택이 되게 단축키만 둔다(⌘Q는 두지 않는다: 문까지 꺼진다)
  func makeMainMenu() {
    let main = NSMenu()
    let appItem = NSMenuItem(); main.addItem(appItem)
    let appMenu = NSMenu(); appItem.submenu = appMenu
    appMenu.addItem(withTitle: "창 닫기", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    let editItem = NSMenuItem(); main.addItem(editItem)
    let edit = NSMenu(title: "편집"); editItem.submenu = edit
    edit.addItem(withTitle: "복사", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "전체 선택", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    NSApp.mainMenu = main
  }
}

let app = NSApplication.shared
let gate = Gate()
app.delegate = gate
app.setActivationPolicy(.accessory)
signal(SIGTERM, SIG_IGN)
let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
term.setEventHandler { NSApp.terminate(nil) }
term.resume()
app.run()
