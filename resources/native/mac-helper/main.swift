// HackMac 조작 도우미: 허락받은 앱의 화면을 읽고 누르는 별도 프로그램(docs/hackmac-mac-helper.md 5절).
// launchd가 띄우고(build/launchd/co.imaginefutures.hackmac.control.plist), 손쉬운 사용·화면 기록 권한은 이 프로그램에만 준다.
//
// HackMac을 그대로 믿지 않는다. 여기서 직접 지키는 것:
//   1. 구멍을 막은 HackMac만 말을 걸 수 있다(CLIENT_REQUIREMENT). 옛 HackMac은 같은 서명이어도 거절한다
//   2. 사용자가 이 프로그램의 창에서 허락한 앱·대상만 조작한다(Consents). HackMac이 "허락됐다"고 말하는 것은 듣지 않는다
//   3. 늘 금지하는 대상(Targets.forbidden)과 암호칸은 허락과 상관없이 거절한다
import AppKit

/// HackMac 본체의 서명 + 보호 폴더 항목(build/entitlements.mac.plist). 이 항목은 실행 통로를 막은 버전에만 있다
let CLIENT_REQUIREMENT = """
identifier "co.imaginefutures.hackmac" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
and certificate leaf[subject.OU] = "493CJL5C9A" and entitlement["com.apple.security.application-groups"] = "493CJL5C9A.hackmac"
"""
let SERVICE = "co.imaginefutures.hackmac.control"

@objc protocol ControlProtocol {
  func call(_ request: Data, reply: @escaping (Data) -> Void)
}

/// 10분 동안 부르는 쪽이 없으면 끝낸다. 스크립트 1회 실행은 5분이 한도라 찾아 둔 번호가 중간에 사라지지 않는다
final class Idle {
  private var timer: DispatchSourceTimer?
  func touch() {
    DispatchQueue.main.async {
      self.timer?.cancel()
      let t = DispatchSource.makeTimerSource(queue: .main)
      t.schedule(deadline: .now() + 600)
      t.setEventHandler { exit(0) }
      t.resume()
      self.timer = t
    }
  }
}
let idle = Idle()

final class Service: NSObject, ControlProtocol, NSXPCListenerDelegate {
  private let work = DispatchQueue(label: "control") // 조작은 한 번에 하나
  let engine = Engine()
  let consents = Consents()

  func listener(_ listener: NSXPCListener, shouldAcceptNewConnection c: NSXPCConnection) -> Bool {
    c.exportedInterface = NSXPCInterface(with: ControlProtocol.self)
    c.exportedObject = self
    c.resume()
    return true
  }

  func call(_ request: Data, reply: @escaping (Data) -> Void) {
    let answer: ([String: Any]) -> Void = { reply((try? JSONSerialization.data(withJSONObject: $0)) ?? Data("{}".utf8)) }
    guard let r = (try? JSONSerialization.jsonObject(with: request)) as? [String: Any], let op = r["op"] as? String else {
      return answer(["ok": false, "code": "usage", "error": "요청을 읽을 수 없음"])
    }
    let app = r["app"] as? String ?? ""
    let scope = Scope(control: r["control"] as? [String] ?? [], screen: r["screen"] as? [String] ?? [])
    idle.touch()
    switch op {
    case "restart": // HackMac이 새로 뜰 때마다. 업데이트로 바뀐 도우미가 돌게 한다(launchd가 다음 요청에 다시 띄운다)
      answer(["ok": true])
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { exit(0) }
    case "stop": // 줄을 서지 않는다
      engine.stop()
      answer(["ok": true])
    case "status":
      answer(["ok": true, "accessibility": AXIsProcessTrusted(), "screen": CGPreflightScreenCaptureAccess()])
    case "ask-permission":
      DispatchQueue.main.async {
        if r["accessibility"] as? Bool == true { _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) }
        if r["screen"] as? Bool == true { _ = CGRequestScreenCaptureAccess() }
        answer(["ok": true])
      }
    case "consented":
      work.async { answer(["ok": true, "value": self.consents.covers(app, scope)]) }
    case "consent":
      let name = r["name"] as? String ?? app
      DispatchQueue.main.async {
        if let bad = scope.all.first(where: { Targets.isForbidden($0) }) {
          return answer(["ok": false, "code": "refused", "error": "\(bad)는 조작할 수 없는 앱이에요"])
        }
        guard askConsent(app: app, name: name, scope: scope) else { return answer(["ok": true, "value": false]) }
        self.work.async {
          let saved = self.consents.grant(app, scope)
          answer(saved ? ["ok": true, "value": true] : ["ok": false, "code": "failed", "error": "허락을 저장하지 못했어요"])
        }
      }
    case "forget":
      work.async { self.consents.forget(app); answer(["ok": true]) }
    case "run":
      let cmd = r["cmd"] as? String ?? ""
      let args = r["args"] as? [String: Any] ?? [:]
      let epoch = engine.epoch
      work.async {
        do {
          answer(["ok": true, "result": try self.engine.run(app: app, scope: self.consents.scope(of: app), cmd: cmd, args: args, epoch: epoch)])
        } catch let e as Refusal {
          answer(["ok": false, "code": e.code, "error": e.message])
        } catch {
          answer(["ok": false, "code": "failed", "error": "\(error)"])
        }
      }
    default:
      answer(["ok": false, "code": "usage", "error": "모르는 요청: \(op)"])
    }
  }
}

/// 허락 창. HackMac이 아니라 이 프로그램이 직접 묻는다 — HackMac의 데이터가 바뀌어도 허락이 생기지 않게
func askConsent(app: String, name: String, scope: Scope) -> Bool {
  let label = { (id: String) -> String in
    guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) else { return id }
    return "\(FileManager.default.displayName(atPath: url.path).replacingOccurrences(of: ".app", with: "")) (\(id))"
  }
  var lines = ["앱: \(name.prefix(60)) (\(app))", ""]
  if !scope.control.isEmpty { lines += ["화면의 버튼을 누르고 글을 넣어요:"] + scope.control.map { "  • \(label($0))" } + [""] }
  if !scope.screen.isEmpty { lines += ["창을 찍어 글자를 읽어요:"] + scope.screen.map { "  • \(label($0))" } + [""] }
  lines += ["HackMac에서 이 앱을 꺼 두면 조작하지 않아요. 조작 중에 ⌃⌥⎋를 누르면 바로 멈춰요."]
  let a = NSAlert()
  a.alertStyle = .warning
  a.messageText = "이 앱이 다른 앱을 조작하게 할까요?"
  a.informativeText = lines.joined(separator: "\n")
  let no = a.addButton(withTitle: "허락 안 함")
  let yes = a.addButton(withTitle: "허락")
  no.keyEquivalent = "\r"
  yes.keyEquivalent = ""
  NSApp.activate(ignoringOtherApps: true)
  a.window.level = .modalPanel
  return a.runModal() == .alertSecondButtonReturn
}

#if CONTROL_CLI
// 개발용: 서명·launchd 없이 엔진만 시험한다(scripts/test-mac-helper.mjs). 배포본에는 들어가지 않는다
runDevCLI()
#else
let service = Service()
let listener = NSXPCListener(machServiceName: SERVICE)
listener.setConnectionCodeSigningRequirement(CLIENT_REQUIREMENT)
listener.delegate = service
listener.resume()
NSApplication.shared.setActivationPolicy(.accessory)
NSApplication.shared.run()
#endif
