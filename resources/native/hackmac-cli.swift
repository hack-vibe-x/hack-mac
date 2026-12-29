// hackmac-cli: 스크립트와 제작 에이전트가 HackMac에 말을 거는 명령 하나.
//   hackmac-cli popup …   resources/bin/hackmac-popup이 부른다(소켓)
//   hackmac-cli tray …    resources/bin/hackmac-tray가 부른다(소켓)
//   hackmac-cli mac …     resources/bin/hackmac-mac이 부른다(소켓 → HackMac → 조작 도우미)
//   hackmac-cli build …   resources/bin/hackmac-build가 부른다(파일 통로, modules/build/inbox.ts)
//
// Node가 아니라 Swift인 이유: 앱 안의 Electron을 Node로 돌리려면 RunAsNode를 켜 둬야 하고,
// 켜 두면 이 Mac의 아무 프로그램이나 HackMac의 신원으로 코드를 돌릴 수 있다(build/after-pack.cjs가 끈다).
// scripts/build-native.mjs가 resources/bin/hackmac-cli로 컴파일한다.
import Foundation

signal(SIGPIPE, SIG_IGN)

let env = ProcessInfo.processInfo.environment
var args = Array(CommandLine.arguments.dropFirst())
let tool = args.isEmpty ? "" : args.removeFirst()

func write(_ text: String, to handle: FileHandle) { try? handle.write(contentsOf: Data(text.utf8)) }
func fail(_ message: String, _ code: Int32 = 2) -> Never {
  write("hackmac-\(tool.isEmpty ? "cli" : tool): \(message)\n", to: .standardError)
  exit(code)
}
func envValue(_ key: String) -> String? {
  guard let v = env[key], !v.isEmpty else { return nil }
  return v
}
func json(_ object: [String: Any]) -> Data {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes]) else { fail("요청을 JSON으로 바꾸지 못함") }
  return data
}

// ── 소켓: JSON 한 줄을 보내고 한 줄을 받는다 ─────────────────

/** 붙지 못하면 nil(errno에 이유) */
func connectSocket(_ path: String) -> Int32? {
  var addr = sockaddr_un()
  addr.sun_family = sa_family_t(AF_UNIX)
  let bytes = Array(path.utf8)
  guard bytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { errno = ENAMETOOLONG; return nil }
  withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: bytes) }
  let fd = socket(AF_UNIX, SOCK_STREAM, 0)
  guard fd >= 0 else { return nil }
  let ok = withUnsafePointer(to: &addr) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
  }
  if ok == 0 { return fd }
  let reason = errno
  close(fd)
  errno = reason
  return nil
}

/** retryFor초 동안 다시 붙어 본다. 연결 실패는 failCode로 끝낸다. 답은 사람이 고를 때까지 기다리므로 제한이 없다 */
func roundTrip(_ request: [String: Any], retryFor: TimeInterval, failCode: Int32) -> Data {
  guard let path = envValue("HACKMAC_POPUP_SOCK") else { fail("HACKMAC_POPUP_SOCK 환경변수가 없음 — HackMac 앱이 실행 중인지 확인하세요") }
  let line = json(request) + Data([0x0A])
  let deadline = Date().addingTimeInterval(retryFor)
  var fd = connectSocket(path)
  while fd == nil && Date() < deadline {
    usleep(100_000)
    fd = connectSocket(path)
  }
  guard let sock = fd else { fail("소켓 연결 실패: \(String(cString: strerror(errno)))", failCode) }

  var sent = 0
  while sent < line.count {
    let n = line.withUnsafeBytes { Darwin.write(sock, $0.baseAddress! + sent, line.count - sent) }
    if n < 0 {
      if errno == EINTR { continue }
      fail("소켓 쓰기 실패: \(String(cString: strerror(errno)))", failCode)
    }
    sent += n
  }
  shutdown(sock, SHUT_WR)

  var reply = Data()
  var chunk = [UInt8](repeating: 0, count: 65_536)
  while true {
    let n = read(sock, &chunk, chunk.count)
    if n < 0 {
      if errno == EINTR { continue }
      fail("소켓 읽기 실패: \(String(cString: strerror(errno)))", failCode)
    }
    if n == 0 { break }
    reply.append(contentsOf: chunk[0..<n])
  }
  return reply.prefix { $0 != 0x0A }
}

// ── popup ─────────────────────────────────────────────

func popup() -> Never {
  let kind = args.first ?? ""
  guard ["select", "prompt", "confirm", "date"].contains(kind) else {
    fail("알 수 없는 모드: \(kind.isEmpty ? "(없음)" : kind) (select/prompt/confirm/date 중 하나)")
  }
  var flags = ["title": "", "prompt": "", "ok": "", "cancel": "", "default": ""]
  var multi = false, byIndex = false
  var defaults: [String] = [], items: [String] = []
  var i = 1
  while i < args.count {
    let arg = args[i]
    if arg == "--" { items = Array(args[(i + 1)...]); break }
    let key = arg.hasPrefix("--") ? String(arg.dropFirst(2)) : arg
    if kind == "select" && (key == "multi" || key == "index") {
      if key == "multi" { multi = true } else { byIndex = true }
      i += 1
      continue
    }
    guard flags[key] != nil else { fail("알 수 없는 옵션: \(arg)") }
    let value = i + 1 < args.count ? args[i + 1] : ""
    flags[key] = value
    if key == "default" && !value.isEmpty { defaults.append(value) }
    i += 2
  }

  var request: [String: Any] = [
    "kind": kind, "title": flags["title"]!, "prompt": flags["prompt"]!, "okLabel": flags["ok"]!, "cancelLabel": flags["cancel"]!,
  ]
  switch kind {
  case "select":
    // 여러 개는 한 줄에 하나씩 돌려주므로 라벨 안의 줄바꿈은 두 개를 고른 것처럼 읽힌다.
    // Swift는 "\r\n"을 글자 하나로 세므로 바이트로 찾는다
    if multi && !byIndex && items.contains(where: { $0.utf8.contains(0x0A) }) { fail("--multi에서 항목에 줄바꿈을 넣으려면 --index를 함께 쓴다") }
    // "그룹\x1f라벨"이면 앞은 구간 헤더, 뒤는 라벨
    request["items"] = items.map { raw -> [String: Any] in
      let u = raw.unicodeScalars
      guard let sep = u.firstIndex(of: "\u{1F}") else { return ["label": raw, "group": NSNull()] }
      return ["group": String(u[..<sep]), "label": String(u[u.index(after: sep)...])]
    }
    request["defaultItem"] = flags["default"]!.isEmpty ? NSNull() : flags["default"]!
    request["multi"] = multi
    request["defaultItems"] = multi ? defaults : []
    request["byIndex"] = byIndex
  case "prompt":
    request["defaultValue"] = flags["default"]!
  case "date":
    request["defaultValue"] = flags["default"]!
    request["markedDates"] = items
  default: break
  }

  let reply = roundTrip(request, retryFor: 0, failCode: 2)
  if reply.isEmpty { exit(1) }
  guard let r = (try? JSONSerialization.jsonObject(with: reply)) as? [String: Any] else {
    fail("응답을 해석할 수 없음: \(String(decoding: reply, as: UTF8.self))")
  }
  guard r["ok"] as? Bool == true else { exit(1) } // 취소 — AppleScript의 -128(사용자 취소)과 같은 의미
  let value = r["value"] as? String ?? ""
  // 여러 개는 끝에도 줄바꿈을 붙인다. 없으면 `while read`가 마지막 것을 빠뜨린다
  write(multi && !value.isEmpty ? value + "\n" : value, to: .standardOutput)
  exit(0)
}

// ── tray ──────────────────────────────────────────────

func tray() -> Never {
  let op = args.first ?? ""
  var request: [String: Any] = ["kind": "tray", "op": op]
  if let token = envValue("HACKMAC_APP_TOKEN") { request["token"] = token }
  if op == "set" {
    var items: [[String: Any]] = []
    var sub: (label: String, items: [[String: Any]])?
    func add(_ item: [String: Any]) { if sub != nil { sub!.items.append(item) } else { items.append(item) } }
    var i = 1
    func next(_ flag: String) -> String {
      i += 1
      guard i < args.count else { fail("\(flag) 뒤에 값이 없음") }
      return args[i]
    }
    while i < args.count {
      let a = args[i]
      switch a {
      case "--icon", "--title", "--tooltip": request[String(a.dropFirst(2))] = next(a)
      case "--item":
        let id = next(a)
        add(["type": "action", "id": id, "label": next(a)])
      case "--info": add(["type": "info", "label": next(a)])
      case "--separator": add(["type": "separator"])
      case "--submenu":
        if sub != nil { fail("하위 메뉴 안에 하위 메뉴를 넣을 수 없음 — 먼저 --end") }
        sub = (next(a), [])
      case "--end":
        guard let s = sub else { fail("--submenu 없이 --end") }
        items.append(["type": "submenu", "label": s.label, "items": s.items])
        sub = nil
      default: fail("알 수 없는 옵션: \(a)")
      }
      i += 1
    }
    if sub != nil { fail("--submenu를 --end로 닫지 않음") }
    request["items"] = items
  } else if op != "clear" {
    fail("알 수 없는 명령: \(op.isEmpty ? "(없음)" : op) (set/clear 중 하나)")
  }
  // HackMac이 막 뜰 때는 상주 앱이 소켓보다 먼저 돌 수 있다. 잠깐 기다려 다시 붙는다
  let reply = roundTrip(request, retryFor: 3, failCode: 1)
  guard let r = (try? JSONSerialization.jsonObject(with: reply)) as? [String: Any] else { fail("HackMac의 답을 읽을 수 없음", 1) }
  guard r["ok"] as? Bool == true else { fail(r["error"] as? String ?? "거절됨", 1) }
  exit(0)
}

// ── mac ───────────────────────────────────────────────

/** 종료 코드: 1 못 찾음·못 함 · 2 잘못 부름 · 3 허락·권한 없음, 금지 · 4 사용자가 멈춤 */
func mac() -> Never {
  let cmd = args.first ?? ""
  // 명령마다 옵션 없이 받는 값의 이름
  let positional: [String: [String]] = ["windows": [], "find": [], "wait": [], "press": ["id"], "set": ["id", "text"], "front": [], "key": ["key"], "type": ["text"], "read": [], "click": []]
  guard var names = positional[cmd] else { fail("알 수 없는 명령: \(cmd.isEmpty ? "(없음)" : cmd) (\(positional.keys.sorted().joined(separator: "·")))") }
  var out: [String: Any] = [:]
  var onlyId = false, onlyText = false
  var i = 1
  while i < args.count {
    let a = args[i]
    i += 1
    switch a {
    case "--id" where cmd == "find" || cmd == "wait": onlyId = true
    case "--text" where cmd == "read": onlyText = true
    case "--gone": out["gone"] = true
    case "--app", "--role", "--title", "--contains", "--window", "--timeout", "--limit", "--x", "--y":
      guard i < args.count else { fail("\(a) 뒤에 값이 없음") }
      let key = String(a.dropFirst(2))
      if ["timeout", "limit", "x", "y"].contains(key) {
        guard let n = Double(args[i]), n.isFinite else { fail("\(a)는 숫자여야 함: \(args[i])") }
        out[key] = n
      } else { out[key] = args[i] }
      i += 1
    default:
      // 넣을 글이 "-"로 시작할 수 있어, 자리가 남아 있으면 값으로 본다
      guard !names.isEmpty else { fail("알 수 없는 옵션: \(a)") }
      out[names.removeFirst()] = a
    }
  }
  guard names.isEmpty else { fail("\(cmd)에 \(names.joined(separator: ", "))가 필요함") }

  let reply = roundTrip(["kind": "mac", "cmd": cmd, "args": out], retryFor: 3, failCode: 1)
  guard let r = (try? JSONSerialization.jsonObject(with: reply)) as? [String: Any] else { fail("HackMac의 답을 읽을 수 없음", 1) }
  guard r["ok"] as? Bool == true else {
    fail(r["error"] as? String ?? "거절됨", ["usage": 2, "refused": 3, "stopped": 4][r["code"] as? String ?? ""] ?? 1)
  }
  let result = r["result"] ?? NSNull()
  let list = result as? [[String: Any]]
  if onlyId { if let id = list?.first?["id"] as? String { write(id + "\n", to: .standardOutput) } }
  else if onlyText { write((list ?? []).compactMap { $0["text"] as? String }.map { $0 + "\n" }.joined(), to: .standardOutput) }
  else if let data = try? JSONSerialization.data(withJSONObject: result, options: [.withoutEscapingSlashes, .sortedKeys, .fragmentsAllowed]) { write(String(decoding: data, as: UTF8.self) + "\n", to: .standardOutput) }
  exit((cmd == "find" || cmd == "windows") && list?.isEmpty == true ? 1 : 0)
}

// ── build ─────────────────────────────────────────────

let buildHelp = """
사용법: "$HACKMAC_BUILD" <명령> ...

진행 알리기(화면에 그대로 보인다)
  step <1-5> [지금 하는 일]      단계 바꾸기: 1 요구 정리 · 2 가능성 평가 · 3 개발 · 4 자체 검증 · 5 사용자 확인
  now <지금 하는 일>             "지금" 줄 한 줄(쉬운 말)
  req <R번호> <요구사항>          요구사항 추가/고치기. 자동으로 시험할 수 없으면 --manual <이유>
                                 사용자에게서 캐낸 합격 기준은 --accept <기준> (여러 번 가능)
  req-remove <R번호>             요구사항 빼기
  ask <부탁할 일>                사용자가 해야 할 일(권한 승인 등). 확인 필요로 표시된다
  ask-done                       부탁이 끝났음
  fail --type <macos|capability|external|unknown> --needed <무엇이 있었으면 됐나> --evidence <근거> [--evidence <근거>]

HackMac에 부탁하기(끝날 때까지 기다린다)
  evaluate                       요구사항으로 가능성 평가(다른 역할이 판정한다)
  handoff                        요구사항을 확정해 전문 담당들(채점·설계·개발·카피·시험·감사)에게 넘긴다. 바로 돌아온다
  cancel                         넘긴 제작을 멈춘다(요구가 바뀌었을 때)
  learn <취향 한 문장>            사용자가 말한 일반적인 취향을 남긴다(다음 제작부터 모든 담당이 본다)
  verify                         ./app 패키지 검증(선언·이식성·문법·시험)
  submit                         검증을 통과하면 사용자의 HackMac에 설치
  status                         지금 진행 기록 요약
"""

func build() -> Never {
  let cmd = args.first ?? ""
  if ["", "help", "--help", "-h"].contains(cmd) {
    write(buildHelp + "\n", to: .standardOutput)
    exit(cmd.isEmpty ? 2 : 0)
  }
  guard let dir = envValue("HACKMAC_BUILD_DIR") else { fail("HACKMAC_BUILD_DIR가 없어요 — HackMac 작업실 안에서만 쓸 수 있어요") }

  func flag(_ name: String) -> [String] {
    var out: [String] = [], i = 0
    while i < args.count {
      if args[i] == name && i + 1 < args.count { i += 1; out.append(args[i]) }
      i += 1
    }
    return out
  }
  func words(from: Int) -> String { args.dropFirst(from).joined(separator: " ") }
  /** `--옵션 값` 짝을 뺀 나머지 글 */
  func rest(from: Int) -> String {
    let a = Array(args.dropFirst(from))
    return a.indices.filter { !a[$0].hasPrefix("--") && !($0 > 0 && a[$0 - 1].hasPrefix("--")) }.map { a[$0] }.joined(separator: " ")
  }
  func event(_ e: [String: Any]) -> [String: Any] { ["cmd": "event", "args": ["event": e]] }
  func setting(_ e: [String: Any], _ key: String, _ value: String?) -> [String: Any] {
    guard let value = value else { return e }
    return e.merging([key: value]) { $1 }
  }
  let second = args.count > 1 ? args[1] : nil

  var request: [String: Any]
  switch cmd {
  case "step":
    let step: Any = second.flatMap { Int($0) } ?? NSNull()
    let now = words(from: 2)
    request = event(setting(["type": "step", "step": step], "now", now.isEmpty ? nil : now))
  case "now": request = event(["type": "now", "text": words(from: 1)])
  case "req":
    var e = setting(["type": "req", "text": rest(from: 2)], "id", second)
    e = setting(e, "manual", flag("--manual").first)
    let accept = flag("--accept")
    if !accept.isEmpty { e["accept"] = accept }
    request = event(e)
  case "req-remove": request = event(setting(["type": "req-remove"], "id", second))
  case "ask": request = event(["type": "ask", "text": words(from: 1)])
  case "ask-done": request = event(["type": "ask-done"])
  case "fail":
    let e = setting(["type": "fail", "evidence": flag("--evidence")], "failure", flag("--type").first)
    request = event(setting(e, "needed", flag("--needed").first))
  case "learn": request = ["cmd": "learn", "args": ["text": words(from: 1)]]
  case "evaluate", "verify", "submit", "status", "handoff", "cancel": request = ["cmd": cmd, "args": [String: Any]()]
  default: fail("모르는 명령 '\(cmd)'\n\n\(buildHelp)")
  }

  let id = String(Int(Date().timeIntervalSince1970 * 1000), radix: 36) + "-" + UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "").prefix(12)
  request["id"] = id
  let files = FileManager.default
  let ask = "\(dir)/inbox/\(id).json", answer = "\(dir)/outbox/\(id).json"
  do {
    try files.createDirectory(atPath: "\(dir)/inbox", withIntermediateDirectories: true)
    try files.createDirectory(atPath: "\(dir)/outbox", withIntermediateDirectories: true)
    // 반쯤 쓴 파일을 HackMac이 읽지 않게 다른 이름으로 쓰고 옮긴다
    try json(request).write(to: URL(fileURLWithPath: ask + ".tmp"))
    try files.moveItem(atPath: ask + ".tmp", toPath: ask)
  } catch { fail("요청을 남기지 못했어요: \(error.localizedDescription)", 1) }

  let limit: TimeInterval = ["evaluate": 600, "verify": 600, "submit": 900][cmd] ?? 15
  let start = Date()
  while true {
    // 읽히지 않으면 아직 쓰는 중이므로 다음 차례에 다시 읽는다
    if let data = files.contents(atPath: answer), let r = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
      try? files.removeItem(atPath: answer)
      let ok = r["ok"] as? Bool == true
      write("\(r["text"] as? String ?? "")\n", to: ok ? .standardOutput : .standardError)
      exit(ok ? 0 : 1)
    }
    if Date().timeIntervalSince(start) > limit {
      try? files.removeItem(atPath: ask)
      fail("HackMac이 \(Int(limit))초 동안 답하지 않았어요 — HackMac이 켜져 있는지 확인해 주세요", 3)
    }
    usleep(150_000)
  }
}

switch tool {
case "popup": popup()
case "tray": tray()
case "mac": mac()
case "build": build()
default: fail("popup/tray/mac/build 중 하나를 준다")
}
