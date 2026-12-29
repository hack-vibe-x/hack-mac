// 도우미 시험용 앱(scripts/test-mac-helper.mjs). 배포본에 들어가지 않는다. 일어난 일을 표준출력에 한 줄씩 적는다
import AppKit
setvbuf(stdout, nil, _IOLBF, 0)
final class D: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
  let w = NSWindow(contentRect: NSRect(x: 200, y: 300, width: 480, height: 320), styleMask: [.titled], backing: .buffered, defer: false)
  let field = NSTextField(frame: NSRect(x: 20, y: 200, width: 300, height: 28))
  func applicationDidFinishLaunching(_ n: Notification) {
    w.title = "도우미 시험"
    let v = w.contentView!
    let label = NSTextField(labelWithString: "오늘 할 일 세 가지")
    label.font = .systemFont(ofSize: 24); label.frame = NSRect(x: 20, y: 260, width: 400, height: 36)
    field.setAccessibilityLabel("제목 칸"); field.delegate = self
    let secret = NSSecureTextField(frame: NSRect(x: 20, y: 160, width: 300, height: 28)); secret.setAccessibilityLabel("암호 칸"); secret.stringValue = "hunter2"
    let save = NSButton(title: "저장", target: self, action: #selector(saveIt)); save.frame = NSRect(x: 20, y: 100, width: 100, height: 32)
    let rename = NSButton(title: "이름 바꾸기", target: self, action: #selector(renameIt(_:))); rename.frame = NSRect(x: 140, y: 100, width: 140, height: 32)
    let focus = NSButton(title: "암호로 이동", target: self, action: #selector(goSecret)); focus.frame = NSRect(x: 300, y: 100, width: 140, height: 32)
    let later = NSButton(title: "나중에", target: self, action: #selector(late)); later.frame = NSRect(x: 20, y: 40, width: 100, height: 32)
    self.secret = secret
    let away = NSButton(title: "물러나기", target: self, action: #selector(goAway)); away.frame = NSRect(x: 300, y: 40, width: 140, height: 32)
    [label, field, secret, save, rename, focus, later, away].forEach(v.addSubview)
    let menu = NSMenu(), item = NSMenuItem(), sub = NSMenu(title: "파일")
    sub.addItem(withTitle: "보관", action: #selector(archive), keyEquivalent: "s"); item.submenu = sub; menu.addItem(item); NSApp.mainMenu = menu
    w.makeKeyAndOrderFront(nil); w.makeFirstResponder(field); NSApp.activate(ignoringOtherApps: true); print("ready")
  }
  var secret: NSTextField!
  @objc func saveIt() { print("saved \(field.stringValue)") }
  @objc func renameIt(_ b: NSButton) { b.title = "바뀜"; print("renamed") }
  @objc func goSecret() { w.makeFirstResponder(secret); print("secret-focus") }
  @objc func goAway() { NSApp.hide(nil); print("hidden") }
  @objc func archive() { print("archived") }
  @objc func late() { DispatchQueue.main.asyncAfter(deadline: .now() + 1) { let l = NSTextField(labelWithString: "완료"); l.frame = NSRect(x: 160, y: 40, width: 100, height: 28); self.w.contentView!.addSubview(l) } }
}
let d = D()
NSApplication.shared.setActivationPolicy(.regular); NSApplication.shared.delegate = d; NSApplication.shared.run()
