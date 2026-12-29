// Electron 메인 프로세스가 macOS에 직접 물어야 하는 것 셋(electron/native.ts가 부른다). scripts/build-native.mjs가 .node로 컴파일한다.
//   groupContainer(id)      같은 서명의 앱만 들어올 수 있는 폴더(macOS 15+)의 경로. 없으면 null
//   peerSession(fd)         유닉스 소켓 상대 프로세스의 세션 번호. 스크립트는 저마다 새 세션으로 띄우므로 누가 불렀는지 알 수 있다
//   control(json, cb)       조작 도우미(resources/native/mac-helper)에 요청 하나. 답은 cb(json | null)
//
// 도우미와의 통신을 Node 소켓이 아니라 XPC로 하는 이유: 양쪽 다 상대의 서명을 macOS가 확인해 준다.
#import <Foundation/Foundation.h>
#include <node_api.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

@protocol ControlProtocol
- (void)call:(NSData *)request reply:(void (^)(NSData *))reply;
@end

static NSString *const SERVICE = @"co.imaginefutures.hackmac.control";
static NSString *const SERVER_REQUIREMENT = @"identifier \"co.imaginefutures.hackmac.control\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[subject.OU] = \"493CJL5C9A\"";

static NSString *text(napi_env env, napi_value v) {
  size_t n = 0;
  if (napi_get_value_string_utf8(env, v, NULL, 0, &n) != napi_ok) return nil;
  NSMutableData *d = [NSMutableData dataWithLength:n + 1];
  napi_get_value_string_utf8(env, v, d.mutableBytes, n + 1, &n);
  return [[NSString alloc] initWithBytes:d.bytes length:n encoding:NSUTF8StringEncoding];
}
static napi_value null(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }

static napi_value GroupContainer(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1], out;
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  NSString *group = argc ? text(env, argv[0]) : nil;
  if (@available(macOS 15.0, *)) {
    NSURL *u = group ? [NSFileManager.defaultManager containerURLForSecurityApplicationGroupIdentifier:group] : nil;
    if (u) { napi_create_string_utf8(env, u.fileSystemRepresentation, NAPI_AUTO_LENGTH, &out); return out; }
  }
  return null(env);
}

static napi_value PeerSession(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1], out; int32_t fd = -1;
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (!argc || napi_get_value_int32(env, argv[0], &fd) != napi_ok) return null(env);
  pid_t pid = 0; socklen_t len = sizeof pid;
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &len) != 0 || pid <= 0) return null(env);
  pid_t sid = getsid(pid);
  if (sid <= 0) return null(env);
  napi_create_int32(env, sid, &out);
  return out;
}

static void deliver(napi_env env, napi_value cb, void *ctx, void *data) {
  NSData *d = data ? (__bridge_transfer NSData *)data : nil;
  if (!env) return;
  napi_value arg = null(env), undef;
  if (d) napi_create_string_utf8(env, d.bytes, d.length, &arg);
  napi_get_undefined(env, &undef);
  napi_call_function(env, undef, cb, 1, &arg, NULL);
}

static NSXPCConnection *connection; // 메인 스레드에서만 만진다

static napi_value Control(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2], name;
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  NSString *req = argc == 2 ? text(env, argv[0]) : nil;
  if (!req) { napi_throw_type_error(env, NULL, "control(json, cb)"); return NULL; }
  napi_threadsafe_function tsfn;
  napi_create_string_utf8(env, "hackmac-control", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(env, argv[1], NULL, name, 0, 1, NULL, NULL, NULL, deliver, &tsfn) != napi_ok) { napi_throw_type_error(env, NULL, "cb"); return NULL; }
  __block BOOL done = NO;
  NSObject *once = [NSObject new];
  void (^finish)(NSData *) = ^(NSData *d) {
    @synchronized(once) { if (done) return; done = YES; }
    napi_call_threadsafe_function(tsfn, d ? (__bridge_retained void *)d : NULL, napi_tsfn_nonblocking);
    napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  };
  if (@available(macOS 13.0, *)) {
    if (!connection) {
      connection = [[NSXPCConnection alloc] initWithMachServiceName:SERVICE options:0];
      connection.remoteObjectInterface = [NSXPCInterface interfaceWithProtocol:@protocol(ControlProtocol)];
      [connection setCodeSigningRequirement:SERVER_REQUIREMENT];
      connection.invalidationHandler = ^{ dispatch_async(dispatch_get_main_queue(), ^{ connection = nil; }); };
      [connection resume];
    }
    id<ControlProtocol> remote = [connection remoteObjectProxyWithErrorHandler:^(NSError *e) { NSLog(@"조작 도우미 연결 실패: %@", e); finish(nil); }];
    [remote call:[req dataUsingEncoding:NSUTF8StringEncoding] reply:^(NSData *d) { finish(d); }];
  } else finish(nil);
  return NULL;
}

NAPI_MODULE_INIT() {
  const struct { const char *name; napi_callback fn; } fns[] = {{"groupContainer", GroupContainer}, {"peerSession", PeerSession}, {"control", Control}};
  for (size_t i = 0; i < 3; i++) {
    napi_value f;
    napi_create_function(env, fns[i].name, NAPI_AUTO_LENGTH, fns[i].fn, NULL, &f);
    napi_set_named_property(env, exports, fns[i].name, f);
  }
  return exports;
}
