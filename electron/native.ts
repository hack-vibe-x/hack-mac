/** resources/native/hackmac-native.m으로 만든 모듈. 배포본에서도 앱과 같은 서명이 아니면 macOS가 싣지 않는다 */
import { app } from 'electron';
import { createRequire } from 'node:module';
import path from 'node:path';

interface Native {
  groupContainer(id: string): string | null;
  peerSession(fd: number): number | null;
  control(json: string, cb: (reply: string | null) => void): void;
}
const dir = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
export const native = createRequire(import.meta.url)(path.join(dir, 'bin', 'hackmac-native.node')) as Native;
