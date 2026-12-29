import Foundation
import Security

struct Scope: Codable, Equatable {
  var control: [String]
  var screen: [String]
  var all: [String] { control + screen }
}

struct Refusal: Error {
  /// usage 잘못 부름 · refused 허락·권한·금지 · notfound 못 찾음 · changed 그새 바뀜 · stopped 멈춤 · failed 그 밖
  let code: String
  let message: String
  init(_ code: String, _ message: String) { self.code = code; self.message = message }
}

enum Targets {
  /// 허락과 상관없이 조작하지 않는 앱. shared/mac.ts의 목록과 같아야 한다(shared/mac.test.ts가 견준다)
  static let forbidden: [String] = [
    // 권한·암호를 다루는 macOS 화면
    "com.apple.systempreferences", "com.apple.keychainaccess", "com.apple.Passwords", "com.apple.SecurityAgent", "com.apple.UserNotificationCenter",
    "com.apple.universalAccessAuthWarn", "com.apple.coreservices.uiagent", "com.apple.loginwindow", "com.apple.LocalAuthentication.UIAgent",
    // 암호 관리 앱
    "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop", "com.lastpass.LastPass", "com.dashlane.dashlanephonefinal", "org.keepassxc.keepassxc", "in.sinew.Enpass-Desktop", "me.proton.pass.electron",
    // 명령을 실행하는 앱: 여기에 글을 넣으면 그 앱의 권한으로 무엇이든 돌릴 수 있다
    "com.apple.Terminal", "com.apple.ScriptEditor2", "com.apple.Automator", "com.apple.shortcuts", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "com.mitchellh.ghostty", "net.kovidgoyal.kitty", "org.alacritty", "com.github.wez.wezterm",
  ]
  static func isForbidden(_ id: String) -> Bool {
    let x = id.lowercased()
    return x.hasPrefix("co.imaginefutures.hackmac") || forbidden.contains { $0.lowercased() == x }
  }
}

/// 허락 기록. 이 프로그램의 서명에 묶인 키체인 항목 하나에 둔다. 다른 프로그램이 지우면 허락이 사라질 뿐이고,
/// 다른 프로그램이 같은 이름으로 만들어 넣은 항목은 macOS가 확인 창 없이는 읽어 주지 않으므로 버린다.
final class Consents {
  private var cache: [String: Scope]?
  private let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: SERVICE, kSecAttrAccount as String: "consents"]

  private func load() -> [String: Scope] {
    if let cache { return cache }
    SecKeychainSetUserInteractionAllowed(false)
    defer { SecKeychainSetUserInteractionAllowed(true) }
    var out: CFTypeRef?
    let status = SecItemCopyMatching(query.merging([kSecReturnData as String: true]) { $1 } as CFDictionary, &out)
    let found = status == errSecSuccess ? (out as? Data).flatMap { try? JSONDecoder().decode([String: Scope].self, from: $0) } : nil
    cache = found ?? [:]
    return cache!
  }

  private func save(_ next: [String: Scope]) -> Bool {
    guard let data = try? JSONEncoder().encode(next) else { return false }
    SecKeychainSetUserInteractionAllowed(false)
    defer { SecKeychainSetUserInteractionAllowed(true) }
    // 늘 지우고 새로 만든다: 고쳐 쓰면 남이 만든 항목의 접근 규칙이 그대로 남는다
    SecItemDelete(query as CFDictionary)
    guard SecItemAdd(query.merging([kSecValueData as String: data, kSecAttrLabel as String: "HackMac 조작 허락"]) { $1 } as CFDictionary, nil) == errSecSuccess else { return false }
    cache = next
    return true
  }

  func scope(of app: String) -> Scope { load()[app] ?? Scope(control: [], screen: []) }
  func covers(_ app: String, _ s: Scope) -> Bool {
    let have = scope(of: app)
    return Set(s.control).isSubset(of: have.control) && Set(s.screen).isSubset(of: have.screen)
  }
  func grant(_ app: String, _ s: Scope) -> Bool { save(load().merging([app: s]) { $1 }) }
  func forget(_ app: String) {
    var all = load()
    if all.removeValue(forKey: app) != nil { _ = save(all) }
  }
}
