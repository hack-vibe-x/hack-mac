#if CONTROL_CLI
import Foundation
/// 표준입력으로 한 줄에 요청 하나({"scope":{"control":[],"screen":[]},"cmd":"find","args":{…},"app":"my.x"}), 표준출력으로 답 한 줄
func runDevCLI() {
  let engine = Engine()
  while let line = readLine() {
    guard let r = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any], let s = r["scope"] as? [String: [String]] else { print("{}"); continue }
    var out: [String: Any]
    do {
      if r["stopBefore"] as? Bool == true { let e = engine.epoch; engine.stop(); _ = try engine.run(app: "x", scope: Scope(control: [], screen: []), cmd: "", args: [:], epoch: e) }
      out = ["ok": true, "result": try engine.run(app: r["app"] as? String ?? "my.test", scope: Scope(control: s["control"] ?? [], screen: s["screen"] ?? []), cmd: r["cmd"] as? String ?? "", args: r["args"] as? [String: Any] ?? [:], epoch: engine.epoch)]
    } catch let e as Refusal { out = ["ok": false, "code": e.code, "error": e.message] } catch { out = ["ok": false, "code": "failed", "error": "\(error)"] }
    print(String(decoding: try! JSONSerialization.data(withJSONObject: out, options: [.withoutEscapingSlashes, .sortedKeys]), as: UTF8.self))
    fflush(stdout)
  }
}
#endif
