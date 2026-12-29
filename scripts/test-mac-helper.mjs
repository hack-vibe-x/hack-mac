// 맥 도우미의 엔진을 시험용 앱에 대고 실제로 돌린다: npm run test:mac
// 부르는 터미널에 손쉬운 사용·화면 기록 권한이 있어야 한다(없으면 그 이유를 말하고 끝난다). 시험 창이 몇 초 뜬다.
// 서명·launchd·허락 창은 여기서 보지 않는다(서명 빌드로 확인: docs/hackmac-mac-helper.md 6절).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { globSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const native = join(dirname(fileURLToPath(import.meta.url)), '../resources/native');
const dir = mkdtempSync(join(tmpdir(), 'hackmac-mactest-'));
const ID = 'test.hackmac.target';
const app = join(dir, 'Target.app/Contents');
mkdirSync(join(app, 'MacOS'), { recursive: true });
writeFileSync(join(app, 'Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${ID}</string><key>CFBundleExecutable</key><string>Target</string><key>CFBundleName</key><string>Target</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
const swiftc = (src, out, ...flags) => execFileSync('xcrun', ['swiftc', '-Onone', '-swift-version', '5', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos15.0`, ...flags, ...src, '-o', out], { stdio: ['ignore', 'inherit', 'pipe'] });
swiftc([join(native, 'test-target/main.swift')], join(app, 'MacOS/Target'));
swiftc(globSync(join(native, 'mac-helper/*.swift')), join(dir, 'control'), '-D', 'CONTROL_CLI');

const target = spawn(join(app, 'MacOS/Target'), { stdio: ['ignore', 'pipe', 'inherit'] });
const seen = [];
createInterface({ input: target.stdout }).on('line', (l) => seen.push(l));
const helper = spawn(join(dir, 'control'), { stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = [];
createInterface({ input: helper.stdout }).on('line', (l) => waiting.shift()?.(JSON.parse(l)));
const ALL = { control: [ID], screen: [ID] };
const call = (cmd, args = {}, scope = ALL, more = {}) => new Promise((r) => { waiting.push(r); helper.stdin.write(`${JSON.stringify({ cmd, args: { app: ID, ...args }, scope, ...more })}\n`); });
const until = async (line) => { for (let i = 0; i < 50 && !seen.includes(line); i++) await new Promise((r) => setTimeout(r, 100)); assert(seen.includes(line), `시험 앱에서 '${line}'이 일어나지 않음: ${seen.join(' | ')}`); };
const ok = (r) => { assert(r.ok, JSON.stringify(r)); return r.result; };
const no = (r, code) => { assert.equal(r.ok, false, JSON.stringify(r)); assert.equal(r.code, code, r.error); return r.error; };
const one = async (args) => { const r = ok(await call('find', args)); assert.equal(r.length, 1, JSON.stringify(r)); return r[0]; };

let failed = 0;
const test = async (name, fn) => { try { await fn(); console.log(`✓ ${name}`); } catch (e) { failed++; console.log(`✗ ${name}\n    ${e.message}`); } };
try {
  await until('ready');
  await new Promise((r) => setTimeout(r, 500));
  console.log('거절');
  await test('허락하지 않은 앱', async () => no(await call('find', { role: 'button' }, { control: ['com.apple.Notes'], screen: [] }), 'refused'));
  await test('화면 읽기만 허락했으면 조작은 거절', async () => no(await call('find', { role: 'button' }, { control: [], screen: [ID] }), 'refused'));
  await test('조작만 허락했으면 화면 읽기는 거절', async () => no(await call('read', {}, { control: [ID], screen: [] }), 'refused'));
  await test('금지 대상은 허락 목록에 있어도 거절', async () => { for (const a of ['com.apple.systempreferences', 'com.apple.Terminal', 'COM.APPLE.keychainaccess', 'co.imaginefutures.hackmac']) no(await call('find', { app: a, role: 'button' }, { control: [a], screen: [a] }), 'refused'); });
  await test('암호칸: 값을 주지 않고, 글을 넣지 않는다', async () => {
    const f = await one({ role: 'field', title: '암호 칸' });
    assert.equal(f.secure, true); assert.equal('value' in f, false);
    assert(!JSON.stringify(ok(await call('find', { role: 'field' }))).includes('hunter2'));
    no(await call('set', { id: f.id, text: 'x' }), 'refused');
  });
  await test('다른 앱이 받은 번호는 못 쓴다', async () => { const b = await one({ role: 'button', title: '저장' }); no(await call('press', { id: b.id }, ALL, { app: 'my.other' }), 'notfound'); });
  await test('멈춤 뒤에 온 옛 요청은 돌지 않는다', async () => no(await call('press', { id: 'e1' }, ALL, { stopBefore: true }), 'stopped'));
  console.log('조작');
  await test('windows', async () => { const w = ok(await call('windows')); assert.equal(w[0].title, '도우미 시험'); });
  await test('set → press', async () => { ok(await call('set', { id: (await one({ role: 'field', title: '제목 칸' })).id, text: '장보기 🛒' })); ok(await call('press', { id: (await one({ role: 'button', title: '저장' })).id })); await until('saved 장보기 🛒'); });
  await test('그새 이름이 바뀐 버튼은 누르지 않는다', async () => { const b = await one({ role: 'button', title: '이름 바꾸기' }); ok(await call('press', { id: b.id })); await until('renamed'); no(await call('press', { id: b.id }), 'changed'); });
  await test('wait: 나타날 때까지, 안 나타나면 시간 초과', async () => { ok(await call('press', { id: (await one({ role: 'button', title: '나중에' })).id })); ok(await call('wait', { title: '완료', timeout: 5 })); no(await call('wait', { title: '없는 것', timeout: 0.5 }), 'notfound'); });
  await test('메뉴 항목 찾아 누르기', async () => { ok(await call('press', { id: (await one({ role: 'menuitem', title: '보관' })).id })); await until('archived'); });
  await test('front → type', async () => { ok(await call('front')); ok(await call('type', { text: ' 우유' })); await new Promise((r) => setTimeout(r, 300)); assert.match((await one({ role: 'field', title: '제목 칸' })).value, /우유/); });
  await test('key: cmd+s', async () => { seen.length = 0; ok(await call('key', { key: 'cmd+s' })); await until('archived'); });
  await test('read(OCR) → click', async () => { const t = ok(await call('read')); assert(t.some((x) => x.text.includes('오늘 할 일')), JSON.stringify(t.map((x) => x.text))); const s = t.find((x) => x.text === '저장'); assert(s, '저장을 못 읽음'); seen.length = 0; ok(await call('click', { x: s.x + s.width / 2, y: s.y + s.height / 2 })); await new Promise((r) => setTimeout(r, 400)); assert(seen.some((l) => l.startsWith('saved')), seen.join()); });
  await test('포커스가 암호칸이면 키를 치지 않는다', async () => { ok(await call('press', { id: (await one({ role: 'button', title: '암호로 이동' })).id })); await until('secret-focus'); no(await call('type', { text: 'x' }), 'refused'); no(await call('key', { key: 'a' }), 'refused'); });
  await test('맨 앞이 아니면 키를 치지 않는다', async () => { ok(await call('press', { id: (await one({ role: 'button', title: '물러나기' })).id })); await until('hidden'); await new Promise((r) => setTimeout(r, 500)); no(await call('key', { key: 'a' }), 'failed'); });
} finally {
  helper.kill(); target.kill(); rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `실패 ${failed}` : '모두 통과');
process.exit(failed ? 1 : 0);
