// Garden Gate: 메뉴 막대 앱(Dock에 안 보임). Garden.app/Contents/Library/LoginItems/Garden Gate.app 에 들어가 macOS 로그인 항목으로 늘 켜진다.
// 2026-11-24 사용자 결정: Garden 문이 맨 위에서 맥 앱과 폰을 둘 다 받고(늘 켜짐), Garden 앱은 켤 때만. 메뉴 막대 아이콘도 문의 것으로.
// 하는 일
//   1. Garden 문(remote/agent.js, Garden 실행 파일을 Node로)을 띄우고 지킨다. 죽으면 다시 켠다(1분에 5번 넘게 죽으면 1분 쉰다)
//   2. 문의 제어 소켓(userData/remote/agent.sock)에 붙어 상태를 받는다
//   3. 메뉴 막대 아이콘: 앱이 켜져 있으면 앱이 보낸 Claude 현황(전엔 앱의 Tray), 꺼져 있으면 아이콘만. 메뉴에 아이폰 연결 상태·Garden 열기·연결 끄고 켜기·문 다시 켜기
//   4. 아이콘 위치를 문을 거쳐 앱에 알린다(앱이 그 아래에 말풍선을 띄운다)
// 빌드: scripts/package.js(swiftc). 시험할 때는 GARDEN_GATE_USERDATA·GARDEN_GATE_EXE·GARDEN_GATE_AGENT로 경로를 바꾼다
import AppKit
import LocalAuthentication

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

// ---------- 3·4. 메뉴 막대 ----------
final class Gate: NSObject, NSApplicationDelegate, NSMenuDelegate {
  let door = Door()
  let link = Link()
  var item: NSStatusItem!
  var tray: [String: Any]? = nil   // 앱이 보낸 Claude 현황(앱이 꺼지면 nil)
  var state: [String: Any] = [:]   // 문의 상태
  var lastFrame = ""

  func applicationDidFinishLaunching(_ n: Notification) {
    item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    item.button?.image = icon(false)
    item.button?.imagePosition = .imageLeft
    item.button?.toolTip = "Garden"
    item.button?.font = NSFont.monospacedDigitSystemFont(ofSize: NSFont.systemFontSize, weight: .regular)
    let menu = NSMenu()
    menu.delegate = self
    menu.autoenablesItems = false
    item.menu = menu
    link.onConnect = { [weak self] in self?.connected() }
    link.onDisconnect = { [weak self] in self?.tray = nil; self?.state = [:]; self?.draw() }
    link.onEvent = { [weak self] ev, d in self?.event(ev, d) }
    door.start()
    link.connect()
    // 아이콘 자리가 바뀌면(다른 메뉴 막대 아이콘이 생기거나 화면이 바뀌면) 앱에 알린다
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
    link.call("trayGet") { [weak self] r in self?.tray = r as? [String: Any]; self?.draw() }
    refresh()
    lastFrame = ""
    sendFrame()
  }
  func refresh() { link.call("state") { [weak self] r in if let s = r as? [String: Any] { self?.state = s } } }
  func event(_ ev: String, _ d: Any?) {
    switch ev {
    case "tray": tray = d as? [String: Any]; draw()
    case "gate-quit": NSApp.terminate(nil) // 새 버전: 앱이 곧 새 Garden Gate를 띄운다
    default: refresh()
    }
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

  // 메뉴는 누르는 순간에 만든다(경과 시간이 멈춰 있지 않게)
  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    sendFrame()
    let now = Date().timeIntervalSince1970 * 1000
    func ago(_ t: Double) -> String { let m = Int((now - t) / 60000); return m < 1 ? "방금" : m < 60 ? "\(m)분" : "\(m / 60)시간 \(m % 60)분" }
    func clock(_ t: Double) -> String { let x = max(0, Int((now - t) / 1000)); return x < 3600 ? String(format: "%d:%02d", x / 60, x % 60) : "\(x / 3600)시간+" }
    if let tray = tray {
      let rows = (tray["rows"] as? [[String: Any]]) ?? []
      var any = false
      for (st, head) in [("wait", "기다림"), ("busy", "작업 중"), ("done", "끝남")] {
        let rs = rows.filter { ($0["st"] as? String) == st }
        if rs.isEmpty { continue }
        if any { menu.addItem(.separator()) }
        any = true
        menu.addItem(disabled(head))
        for r in rs {
          let name = r["name"] as? String ?? ""
          let n = r["n"] as? Int ?? 1
          let text = r["text"] as? String ?? ""
          let since = (r["since"] as? Double) ?? now
          let when = st == "wait" ? clock(since) : st == "busy" ? ago(since) : ""
          var label = name + (n > 1 ? " (\(n))" : "")
          if !text.isEmpty { label += " · " + text }
          if !when.isEmpty { label += " · " + when }
          let mi = NSMenuItem(title: label, action: #selector(goRow(_:)), keyEquivalent: "")
          mi.target = self
          mi.representedObject = ["id": r["id"] ?? "", "st": st]
          if let detail = r["detail"] as? String, !detail.isEmpty {
            if #available(macOS 14.4, *) { mi.subtitle = detail.count > 60 ? String(detail.prefix(59)) + "…" : detail }
          }
          menu.addItem(mi)
        }
      }
      if !any { menu.addItem(disabled("일하는 Claude가 없어요")) }
      menu.addItem(.separator())
    }
    // 아이폰 연결
    if !link.connected {
      menu.addItem(disabled("Garden 문에 닿지 못했어요"))
    } else {
      let phone = (state["phone"] as? Bool) ?? false
      let n = (state["devices"] as? [Any])?.count ?? 0
      let err = state["err"] as? String ?? ""
      menu.addItem(disabled(phone ? (err.isEmpty ? "아이폰 연결 켜짐 · 기기 \(n)대" : "아이폰 연결 · " + err) : "아이폰 연결 꺼짐"))
    }
    menu.addItem(.separator())
    menu.addItem(action("Garden 열기", #selector(openGarden)))
    if link.connected {
      let phone = (state["phone"] as? Bool) ?? false
      menu.addItem(action(phone ? "아이폰 연결 끄기" : "아이폰 연결 켜기…", phone ? #selector(phoneOff) : #selector(phoneOn)))
    }
    menu.addItem(action("Garden 문 다시 켜기", #selector(restartDoor)))
  }
  func disabled(_ t: String) -> NSMenuItem { let m = NSMenuItem(title: t, action: nil, keyEquivalent: ""); m.isEnabled = false; return m }
  func action(_ t: String, _ s: Selector) -> NSMenuItem { let m = NSMenuItem(title: t, action: s, keyEquivalent: ""); m.target = self; return m }

  @objc func goRow(_ sender: NSMenuItem) {
    guard let d = sender.representedObject as? [String: Any] else { return }
    link.call("go", [d["id"] ?? "", d["st"] ?? ""])
  }
  @objc func openGarden() {
    NSWorkspace.shared.openApplication(at: gardenURL, configuration: NSWorkspace.OpenConfiguration()) { _, _ in }
  }
  @objc func phoneOff() { link.call("phoneOff") { [weak self] r in if let s = r as? [String: Any] { self?.state = s } } }
  // 켜기는 접근을 넓히는 일이라 맥 주인 확인(지문 → 워치 → 맥 암호)을 받는다(docs/remote-access.md '맥 주인 확인')
  @objc func phoneOn() {
    let ctx = LAContext()
    var e: NSError?
    guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &e) else { return }
    ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "아이폰 연결 켜기") { ok, _ in
      guard ok else { return }
      DispatchQueue.main.async { self.link.call("phoneOn") { r in if let s = r as? [String: Any] { self.state = s } } }
    }
  }
  @objc func restartDoor() { door.restart() }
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
