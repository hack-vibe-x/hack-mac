import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ScreenCaptureKit
import Vision

/// 찾은 요소. 번호를 받은 앱만 쓸 수 있고, 누르기 직전에 같은 것인지 다시 본다
private struct Handle { let app: String; let bundle: String; let pid: pid_t; let element: AXUIElement; let role: String; let title: String }

private let ROLES: [String: Set<String>] = [
  "button": ["AXButton", "AXMenuButton", "AXPopUpButton", "AXDisclosureTriangle"],
  "field": ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"],
  "checkbox": ["AXCheckBox", "AXSwitch", "AXRadioButton"],
  "link": ["AXLink"],
  "menuitem": ["AXMenuItem", "AXMenuBarItem"],
  "text": ["AXStaticText", "AXHeading"],
  "row": ["AXRow", "AXCell"],
]
private let MAX_NODES = 6000

final class Engine: @unchecked Sendable {
  private var handles: [String: Handle] = [:]
  private var order: [String] = []
  private var next = 1
  private let lock = NSLock()
  private var _epoch = 0

  /// stop()을 부를 때마다 오른다. 요청을 받을 때의 값과 다르면 그 요청은 멈춘다
  var epoch: Int { lock.lock(); defer { lock.unlock() }; return _epoch }
  func stop() { lock.lock(); _epoch += 1; lock.unlock() }
  private var current = 0
  private func checkStopped() throws { if epoch != current { throw Refusal("stopped", "사용자가 멈췄어요") } }

  func run(app: String, scope: Scope, cmd: String, args: [String: Any], epoch: Int) throws -> Any {
    current = epoch
    try checkStopped()
    let str = { (k: String) -> String? in (args[k] as? String).flatMap { $0.isEmpty ? nil : $0 } }
    /// 대상 앱: 금지 목록 → 허락 → 권한 순서로 본다
    func target(_ allowed: [String]) throws -> NSRunningApplication {
      guard let id = str("app") else { throw Refusal("usage", "--app에 대상 앱의 번들 id가 필요해요") }
      return try check(id, allowed)
    }
    switch cmd {
    case "windows":
      if str("app") != nil { return try windows(target(scope.control)) }
      return try scope.control.filter { !Targets.isForbidden($0) }.flatMap { id -> [[String: Any]] in
        NSRunningApplication.runningApplications(withBundleIdentifier: id).isEmpty ? [] : try windows(check(id, scope.control))
      }
    case "find":
      return try find(app, target(scope.control), args)
    case "wait":
      let t = try target(scope.control)
      let limit = min(max(args["timeout"] as? Double ?? 10, 0.1), 120)
      let gone = args["gone"] as? Bool ?? false
      let deadline = Date().addingTimeInterval(limit)
      while true {
        try checkStopped()
        let hits = try find(app, t, args)
        if hits.isEmpty == gone { return hits }
        if Date() > deadline { throw Refusal("notfound", gone ? "\(Int(limit))초 안에 사라지지 않았어요" : "\(Int(limit))초 안에 나타나지 않았어요") }
        usleep(300_000)
      }
    case "press":
      let h = try handle(app, str("id"), scope)
      guard actions(h.element).contains(kAXPressAction) else { throw Refusal("failed", "'\(h.title)'은(는) 누를 수 있는 요소가 아니에요. click으로 좌표를 눌러 보세요") }
      let r = AXUIElementPerformAction(h.element, kAXPressAction as CFString)
      // 누르면 창이 닫히는 버튼은 답을 못 하고 끝난다(cannotComplete). 눌린 것으로 본다
      guard r == .success || r == .cannotComplete else { throw Refusal("failed", "누르지 못했어요(\(r.rawValue))") }
      return ["title": h.title, "role": h.role]
    case "set":
      let h = try handle(app, str("id"), scope)
      guard let text = args["text"] as? String else { throw Refusal("usage", "넣을 글이 필요해요") }
      if isSecure(h.element) { throw Refusal("refused", "암호칸에는 글을 넣지 않아요") }
      var settable = DarwinBoolean(false)
      AXUIElementIsAttributeSettable(h.element, kAXValueAttribute as CFString, &settable)
      guard settable.boolValue, AXUIElementSetAttributeValue(h.element, kAXValueAttribute as CFString, text as CFString) == .success else {
        throw Refusal("failed", "'\(h.title)'에 글을 바로 넣을 수 없어요. press로 칸을 고른 뒤 type을 써 보세요")
      }
      return ["title": h.title, "role": h.role]
    case "front":
      let t = try target(scope.control)
      try bringFront(t)
      return ["app": t.bundleIdentifier ?? ""]
    case "key":
      let t = try target(scope.control)
      let (code, flags) = try parseKey(str("key") ?? "")
      try requireFront(t)
      try refuseSecureFocus(t)
      post(t, code, flags)
      return ["key": str("key") ?? ""]
    case "type":
      let t = try target(scope.control)
      guard let text = args["text"] as? String, !text.isEmpty else { throw Refusal("usage", "넣을 글이 필요해요") }
      guard text.count <= 5000 else { throw Refusal("usage", "한 번에 5000자까지예요") }
      for ch in text {
        try checkStopped()
        // 치는 도중에 포커스가 암호칸이나 다른 앱으로 옮겨 갈 수 있다
        try requireFront(t)
        try refuseSecureFocus(t)
        if ch == "\n" { post(t, UInt16(kVK_Return), []); continue }
        for down in [true, false] {
          let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)!
          let u = Array(String(ch).utf16)
          e.keyboardSetUnicodeString(stringLength: u.count, unicodeString: u)
          e.flags = []
          e.postToPid(t.processIdentifier)
        }
        usleep(3_000)
      }
      return ["length": text.count]
    case "read":
      return try read(target(scope.screen))
    case "click":
      let t = try target(scope.control)
      guard let x = args["x"] as? Double, let y = args["y"] as? Double else { throw Refusal("usage", "--x와 --y가 필요해요(창 왼쪽 위에서 잰 값)") }
      return try click(t, x, y)
    default:
      throw Refusal("usage", "모르는 명령: \(cmd)")
    }
  }

  // ── 대상 ────────────────────────────────

  private func check(_ id: String, _ allowed: [String]) throws -> NSRunningApplication {
    if Targets.isForbidden(id) { throw Refusal("refused", "\(id)는 조작할 수 없는 앱이에요") }
    guard allowed.contains(id) else { throw Refusal("refused", "\(id)를 조작하도록 허락받지 않았어요") }
    guard AXIsProcessTrusted() else { throw Refusal("refused", "시스템 설정 > 개인정보 보호 및 보안 > 손쉬운 사용에서 ‘HackMac 조작 도우미’를 켜 주세요") }
    guard let t = NSRunningApplication.runningApplications(withBundleIdentifier: id).first else { throw Refusal("notfound", "\(id)가 켜져 있지 않아요") }
    return t
  }

  private func handle(_ app: String, _ id: String?, _ scope: Scope) throws -> Handle {
    guard let id, let h = handles[id], h.app == app else { throw Refusal("notfound", "번호 \(id ?? "(없음)")를 몰라요. find로 다시 찾으세요") }
    _ = try check(h.bundle, scope.control)
    var pid: pid_t = 0
    guard AXUIElementGetPid(h.element, &pid) == .success, pid == h.pid, string(h.element, kAXRoleAttribute) == h.role, title(h.element) == h.title else {
      throw Refusal("changed", "'\(h.title)'이(가) 그새 바뀌었어요. find로 다시 찾으세요")
    }
    return h
  }

  // ── 손쉬운 사용 읽기 ─────────────────────────

  private func value(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
  }
  private func string(_ e: AXUIElement, _ name: String) -> String { value(e, name) as? String ?? "" }
  private func element(_ e: AXUIElement, _ name: String) -> AXUIElement? {
    guard let v = value(e, name), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
  }
  private func children(_ e: AXUIElement) -> [AXUIElement] { value(e, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
  private func actions(_ e: AXUIElement) -> [String] {
    var a: CFArray?
    return AXUIElementCopyActionNames(e, &a) == .success ? a as? [String] ?? [] : []
  }
  private func isSecure(_ e: AXUIElement) -> Bool { string(e, kAXSubroleAttribute) == kAXSecureTextFieldSubrole }
  private func frame(_ e: AXUIElement) -> CGRect? {
    var p = CGPoint.zero, s = CGSize.zero
    guard let pv = value(e, kAXPositionAttribute), let sv = value(e, kAXSizeAttribute), CFGetTypeID(pv) == AXValueGetTypeID(), CFGetTypeID(sv) == AXValueGetTypeID(),
      AXValueGetValue(pv as! AXValue, .cgPoint, &p), AXValueGetValue(sv as! AXValue, .cgSize, &s) else { return nil }
    return CGRect(origin: p, size: s)
  }
  /// 사람이 보는 이름: 제목 → 설명 → 딸린 이름표 → (글자 요소면) 내용
  private func title(_ e: AXUIElement) -> String {
    for k in [kAXTitleAttribute, kAXDescriptionAttribute] { let s = string(e, k); if !s.isEmpty { return s } }
    if let label = element(e, kAXTitleUIElementAttribute) {
      for k in [kAXValueAttribute, kAXTitleAttribute] { let s = string(label, k); if !s.isEmpty { return s } }
    }
    if ROLES["text"]!.contains(string(e, kAXRoleAttribute)) { return string(e, kAXValueAttribute) }
    return string(e, kAXPlaceholderValueAttribute)
  }

  private func root(_ t: NSRunningApplication) -> AXUIElement {
    let e = AXUIElementCreateApplication(t.processIdentifier)
    AXUIElementSetMessagingTimeout(e, 3)
    // Electron·Chromium 앱은 이 표시를 받아야 웹 화면의 요소를 내놓는다
    AXUIElementSetAttributeValue(e, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    return e
  }

  private func windows(_ t: NSRunningApplication) throws -> [[String: Any]] {
    let main = element(root(t), kAXMainWindowAttribute)
    return (value(root(t), kAXWindowsAttribute) as? [AXUIElement] ?? []).map { w in
      let f = frame(w) ?? .zero
      return ["app": t.bundleIdentifier ?? "", "title": string(w, kAXTitleAttribute), "x": Int(f.minX), "y": Int(f.minY), "width": Int(f.width), "height": Int(f.height),
              "main": main.map { CFEqual($0, w) } ?? false, "minimized": value(w, kAXMinimizedAttribute) as? Bool ?? false]
    }
  }

  private func find(_ app: String, _ t: NSRunningApplication, _ args: [String: Any]) throws -> [[String: Any]] {
    let roleName = args["role"] as? String ?? ""
    guard roleName.isEmpty || ROLES[roleName] != nil else { throw Refusal("usage", "--role은 \(ROLES.keys.sorted().joined(separator: "·")) 중 하나") }
    let roles = ROLES[roleName]
    let want = args["title"] as? String ?? ""
    let part = args["contains"] as? String ?? ""
    let inWindow = args["window"] as? String ?? ""
    if roleName.isEmpty && want.isEmpty && part.isEmpty { throw Refusal("usage", "--role·--title·--contains 중 하나는 필요해요") }
    let limit = min(max(Int(args["limit"] as? Double ?? 20), 1), 100)

    let r = root(t)
    // 메뉴 막대는 메뉴 항목을 찾을 때만 본다(늘 있어서 다른 결과를 가린다)
    var queue: [AXUIElement] = roleName == "menuitem" ? [element(r, kAXMenuBarAttribute)].compactMap { $0 } : []
    let main = element(r, kAXMainWindowAttribute)
    let all = value(r, kAXWindowsAttribute) as? [AXUIElement] ?? []
    queue += (main.map { [$0] } ?? []) + all.filter { w in main.map { !CFEqual($0, w) } ?? true }
    if !inWindow.isEmpty { queue = queue.filter { string($0, kAXTitleAttribute).contains(inWindow) } }

    var out: [[String: Any]] = []
    var i = 0
    while i < queue.count && i < MAX_NODES && out.count < limit {
      if i % 200 == 0 { try checkStopped() }
      let e = queue[i]
      i += 1
      let role = string(e, kAXRoleAttribute)
      if roles?.contains(role) ?? true {
        let name = title(e)
        if (want.isEmpty || name == want) && (part.isEmpty || name.localizedCaseInsensitiveContains(part)) {
          let secure = isSecure(e)
          var item: [String: Any] = ["id": remember(Handle(app: app, bundle: t.bundleIdentifier ?? "", pid: t.processIdentifier, element: e, role: role, title: name)),
                                     "role": role, "title": name, "enabled": value(e, kAXEnabledAttribute) as? Bool ?? true]
          if secure { item["secure"] = true } else if let v = value(e, kAXValueAttribute) { item["value"] = (v as? String) ?? (v as? NSNumber).map { $0.stringValue } ?? "" }
          if let f = frame(e) { item.merge(["x": Int(f.minX), "y": Int(f.minY), "width": Int(f.width), "height": Int(f.height)]) { $1 } }
          out.append(item)
        }
      }
      queue += children(e)
    }
    return out
  }

  private func remember(_ h: Handle) -> String {
    let id = "e\(next)"
    next += 1
    handles[id] = h
    order.append(id)
    if order.count > 2000 { for old in order.prefix(500) { handles[old] = nil }; order.removeFirst(500) }
    return id
  }

  // ── 키·마우스 ─────────────────────────────

  /// 앱에 직접 묻는다. NSWorkspace.frontmostApplication은 메인 런루프가 돌아야 갱신돼 옛 값을 줄 수 있다
  private func isFront(_ t: NSRunningApplication) -> Bool { value(root(t), kAXFrontmostAttribute) as? Bool ?? false }
  private func requireFront(_ t: NSRunningApplication) throws {
    guard isFront(t) else { throw Refusal("failed", "\(t.localizedName ?? "그 앱")이 맨 앞에 있지 않아요. front로 먼저 앞으로 가져오세요") }
  }
  private func bringFront(_ t: NSRunningApplication) throws {
    if isFront(t) { return }
    AXUIElementSetAttributeValue(root(t), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    t.activate()
    for _ in 0..<20 { if isFront(t) { return }; try checkStopped(); usleep(100_000) }
    throw Refusal("failed", "\(t.localizedName ?? "그 앱")을 앞으로 가져오지 못했어요")
  }
  private func refuseSecureFocus(_ t: NSRunningApplication) throws {
    if IsSecureEventInputEnabled() { throw Refusal("refused", "암호를 입력하는 중이라 키를 누르지 않아요") }
    if let f = element(root(t), kAXFocusedUIElementAttribute), isSecure(f) { throw Refusal("refused", "암호칸에는 글을 넣지 않아요") }
  }

  /// 그 앱에만 보낸다(전역으로 보내면 다른 앱이나 HackMac 단축키가 받는다)
  private func post(_ t: NSRunningApplication, _ code: UInt16, _ flags: CGEventFlags) {
    for down in [true, false] {
      let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)!
      e.flags = flags
      e.postToPid(t.processIdentifier)
    }
  }

  private func parseKey(_ s: String) throws -> (UInt16, CGEventFlags) {
    let parts = s.lowercased().split(separator: "+").map(String.init)
    var flags: CGEventFlags = []
    for m in parts.dropLast() {
      switch m {
      case "cmd": flags.insert(.maskCommand)
      case "shift": flags.insert(.maskShift)
      case "alt", "opt": flags.insert(.maskAlternate)
      case "ctrl": flags.insert(.maskControl)
      default: throw Refusal("usage", "모르는 조합키: \(m) (cmd·shift·alt·ctrl)")
      }
    }
    let named: [String: Int] = ["return": kVK_Return, "tab": kVK_Tab, "space": kVK_Space, "delete": kVK_Delete, "esc": kVK_Escape, "left": kVK_LeftArrow, "right": kVK_RightArrow, "up": kVK_UpArrow, "down": kVK_DownArrow, "home": kVK_Home, "end": kVK_End, "pageup": kVK_PageUp, "pagedown": kVK_PageDown]
    let ansi: [Character: Int] = [
      "a": kVK_ANSI_A, "b": kVK_ANSI_B, "c": kVK_ANSI_C, "d": kVK_ANSI_D, "e": kVK_ANSI_E, "f": kVK_ANSI_F, "g": kVK_ANSI_G, "h": kVK_ANSI_H, "i": kVK_ANSI_I, "j": kVK_ANSI_J, "k": kVK_ANSI_K, "l": kVK_ANSI_L, "m": kVK_ANSI_M,
      "n": kVK_ANSI_N, "o": kVK_ANSI_O, "p": kVK_ANSI_P, "q": kVK_ANSI_Q, "r": kVK_ANSI_R, "s": kVK_ANSI_S, "t": kVK_ANSI_T, "u": kVK_ANSI_U, "v": kVK_ANSI_V, "w": kVK_ANSI_W, "x": kVK_ANSI_X, "y": kVK_ANSI_Y, "z": kVK_ANSI_Z,
      "0": kVK_ANSI_0, "1": kVK_ANSI_1, "2": kVK_ANSI_2, "3": kVK_ANSI_3, "4": kVK_ANSI_4, "5": kVK_ANSI_5, "6": kVK_ANSI_6, "7": kVK_ANSI_7, "8": kVK_ANSI_8, "9": kVK_ANSI_9,
      ",": kVK_ANSI_Comma, ".": kVK_ANSI_Period, "/": kVK_ANSI_Slash, "-": kVK_ANSI_Minus, "=": kVK_ANSI_Equal, "[": kVK_ANSI_LeftBracket, "]": kVK_ANSI_RightBracket]
    guard let last = parts.last, let code = named[last] ?? (last.count == 1 ? ansi[last.first!] : nil) else { throw Refusal("usage", "모르는 키: \(s) (예: cmd+s, return, cmd+shift+n)") }
    return (UInt16(code), flags)
  }

  private func mainWindow(_ t: NSRunningApplication) throws -> CGRect {
    let r = root(t)
    let w = element(r, kAXMainWindowAttribute) ?? element(r, kAXFocusedWindowAttribute) ?? (value(r, kAXWindowsAttribute) as? [AXUIElement])?.first
    guard let w, let f = frame(w) else { throw Refusal("notfound", "\(t.localizedName ?? "그 앱")에 열린 창이 없어요") }
    return f
  }

  private func click(_ t: NSRunningApplication, _ x: Double, _ y: Double) throws -> Any {
    try bringFront(t)
    let w = try mainWindow(t)
    guard x >= 0, y >= 0, x < w.width, y < w.height else { throw Refusal("usage", "창(\(Int(w.width))×\(Int(w.height))) 밖의 좌표예요") }
    let p = CGPoint(x: w.minX + x, y: w.minY + y)
    // 그 자리에 다른 앱의 창이 덮여 있으면 누르지 않는다
    var hit: AXUIElement?
    var pid: pid_t = 0
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(p.x), Float(p.y), &hit) == .success, let hit, AXUIElementGetPid(hit, &pid) == .success, pid == t.processIdentifier else {
      throw Refusal("failed", "그 자리에 다른 앱이 있어 누르지 않았어요")
    }
    let back = CGEvent(source: nil)?.location
    for (type, wait) in [(CGEventType.mouseMoved, 20_000), (.leftMouseDown, 40_000), (.leftMouseUp, 20_000)] {
      CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
      usleep(UInt32(wait))
    }
    if let back { CGWarpMouseCursorPosition(back) }
    return ["x": Int(x), "y": Int(y)]
  }

  // ── 화면 읽기 ─────────────────────────────

  private func read(_ t: NSRunningApplication) throws -> Any {
    guard CGPreflightScreenCaptureAccess() else { throw Refusal("refused", "시스템 설정 > 개인정보 보호 및 보안 > 화면 및 시스템 오디오 녹음에서 ‘HackMac 조작 도우미’를 켜 주세요") }
    let area = try mainWindow(t)
    let shot = try wait { () async throws -> (CGImage, CGRect) in
      let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
      let mine = content.windows.filter { $0.owningApplication?.processID == t.processIdentifier && $0.windowLayer == 0 }
      guard let w = mine.min(by: { distance($0.frame, area) < distance($1.frame, area) }) else { throw Refusal("notfound", "화면에 보이는 창이 없어요") }
      let c = SCStreamConfiguration()
      c.width = Int(w.frame.width * 2)
      c.height = Int(w.frame.height * 2)
      c.showsCursor = false
      return (try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: w), configuration: c), w.frame)
    }
    try checkStopped()
    let ask = VNRecognizeTextRequest()
    ask.recognitionLevel = .accurate
    ask.recognitionLanguages = ["ko-KR", "en-US"]
    try VNImageRequestHandler(cgImage: shot.0).perform([ask])
    let (w, h) = (shot.1.width, shot.1.height)
    return (ask.results ?? []).compactMap { o -> [String: Any]? in
      guard let text = o.topCandidates(1).first?.string else { return nil }
      let b = o.boundingBox
      return ["text": text, "x": Int(b.minX * w), "y": Int((1 - b.maxY) * h), "width": Int(b.width * w), "height": Int(b.height * h)]
    }
  }

  private func wait<T>(_ body: @escaping @Sendable () async throws -> T) throws -> T {
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var out: Result<T, Error>?
    Task.detached { do { out = .success(try await body()) } catch { out = .failure(error) }; done.signal() }
    guard done.wait(timeout: .now() + 15) == .success else { throw Refusal("failed", "화면을 15초 안에 찍지 못했어요") }
    return try out!.get()
  }
}

private func distance(_ a: CGRect, _ b: CGRect) -> CGFloat { abs(a.minX - b.minX) + abs(a.minY - b.minY) + abs(a.width - b.width) + abs(a.height - b.height) }
