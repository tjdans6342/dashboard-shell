// 맥 주인 확인: 지문 → Apple Watch → 맥 암호 (LAPolicy.deviceOwnerAuthentication)
// Garden이 아이폰 연결을 켜거나 새 기기를 허락할 때 부른다(docs/remote-access.md '맥 주인 확인').
// Electron의 promptTouchID는 지문만 확인해, 덮개를 닫고 외부 모니터로 쓸 때(지문 센서 없음) 막혔다.
// 빌드: scripts/package.js가 swiftc로 src/remote/bin/Garden을 만든다(확인 창에 실행 파일 이름이 떠서 Garden). 결과는 표준 출력 한 줄(ok / fail <코드> / unavailable <코드>)
import Foundation
import LocalAuthentication

let reason = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "Garden"
let ctx = LAContext()
var err: NSError?
guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else {
  print("unavailable \(err?.code ?? 0)")
  exit(2)
}
let done = DispatchSemaphore(value: 0)
var ok = false
var code = 0
ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, e in
  ok = success
  code = (e as NSError?)?.code ?? 0
  done.signal()
}
done.wait()
print(ok ? "ok" : "fail \(code)")
exit(ok ? 0 : 1)
