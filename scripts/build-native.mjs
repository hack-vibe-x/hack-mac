// resources/native/hackmac-cli.swift → resources/bin/hackmac-cli. 소스가 더 새로울 때만 컴파일한다.
// npm run dev/build와 vitest(globalSetup)가 부른다. Xcode 명령줄 도구가 있어야 한다(xcode-select --install).
import { execFileSync } from 'node:child_process';
import { renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'resources/native/hackmac-cli.swift');
const out = join(root, 'resources/bin/hackmac-cli');
const mtime = (p) => { try { return statSync(p).mtimeMs; } catch { return 0; } };

export default function buildNative() {
  if (mtime(out) >= mtime(src)) return;
  const tmp = `${out}.${process.pid}.tmp`;
  try {
    // Electron 33이 도는 가장 낮은 macOS에 맞춘다
    execFileSync('xcrun', ['swiftc', '-O', '-swift-version', '5', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos11.0`, src, '-o', tmp], { stdio: 'inherit' });
    renameSync(tmp, out);
  } finally {
    rmSync(tmp, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) buildNative();
