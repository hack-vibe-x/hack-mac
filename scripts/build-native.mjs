// resources/native의 소스를 컴파일한다. 소스가 더 새로울 때만. 결과는 커밋하지 않는다.
//   hackmac-cli.swift → resources/bin/hackmac-cli              스크립트가 부르는 명령
//   hackmac-native.m  → resources/bin/hackmac-native.node      Electron 메인 프로세스가 싣는 모듈
//   mac-helper/       → resources/native/out/HackMac Control.app  조작 도우미(서명은 build/after-pack.cjs)
// npm run dev/build와 vitest(globalSetup)가 부른다. Xcode 명령줄 도구가 있어야 한다(xcode-select --install).
import { execFile } from 'node:child_process';
import { cpSync, globSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const native = join(root, 'resources/native');
const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
const mtime = (p) => { try { return statSync(p).mtimeMs; } catch { return 0; } };

async function compile(out, sources, command) {
  const self = fileURLToPath(import.meta.url);
  if (mtime(out) >= Math.max(...[...sources, self].map(mtime))) return;
  mkdirSync(dirname(out), { recursive: true });
  const tmp = `${out}.${process.pid}.tmp`;
  try {
    const { stderr } = await promisify(execFile)('xcrun', [...command, ...sources, '-o', tmp]);
    if (stderr) console.error(stderr);
    renameSync(tmp, out);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export default async function buildNative() {
  const headers = createRequire(import.meta.url)('node-api-headers').include_dir;
  const contents = join(native, 'out/HackMac Control.app/Contents');
  await Promise.all([
    // Electron 33이 도는 가장 낮은 macOS에 맞춘다
    compile(join(root, 'resources/bin/hackmac-cli'), [join(native, 'hackmac-cli.swift')], ['swiftc', '-O', '-swift-version', '5', '-target', `${arch}-apple-macos11.0`]),
    compile(join(root, 'resources/bin/hackmac-native.node'), [join(native, 'hackmac-native.m')],
      ['clang', '-O2', '-Wall', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup', '-target', `${arch}-apple-macos11.0`, '-DNAPI_VERSION=8', '-I', headers, '-framework', 'Foundation']),
    // 도우미는 HackMac의 보호 폴더와 같은 조건(macOS 15+)에서만 쓴다. SecKeychain은 옛 것이라 경고가 나오지만, 창 없이 읽기를 막는 길이 이것뿐이다
    compile(join(contents, 'MacOS/HackMac Control'), globSync(join(native, 'mac-helper/*.swift')), ['swiftc', '-O', '-suppress-warnings', '-swift-version', '5', '-target', `${arch}-apple-macos15.0`]),
  ]);
  mkdirSync(join(contents, 'Resources'), { recursive: true });
  cpSync(join(native, 'mac-helper/Info.plist'), join(contents, 'Info.plist'));
  cpSync(join(root, 'build/icon.icns'), join(contents, 'Resources/icon.icns'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildNative();
