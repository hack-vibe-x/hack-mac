import { expect, test } from '@playwright/test';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchApp, type AppHandle } from './helpers';

// 앱 스크립트 → resources/bin/hackmac-mac → 소켓 → 어느 앱인지 확인 → 허락 확인까지. 진짜 조작 도우미는 서명한 배포본에서만
// 돌므로 답만 HACKMAC_E2E_MAC으로 준다(electron/macHost.ts). 도우미 자체는 npm run test:mac이 시험한다.
const ID = 'my.mac';
let handle: AppHandle | null = null;
test.afterEach(async () => {
  await handle?.cleanup();
  handle = null;
});

const seed = (userData: string) => {
  const dir = join(userData, 'apps', ID, 'v1');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  // 스크립트 안의 osascript가 부른 셸도 같은 앱으로 알아봐야 한다
  writeFileSync(join(dir, 'scripts', 'x.sh'), `#!/bin/zsh
echo "$HACKMAC_POPUP_SOCK" > "$HACKMAC_DATA_DIR/sock.txt"
"$HACKMAC_MAC" find --app com.apple.Notes --role button > "$HACKMAC_DATA_DIR/direct.txt" 2>&1; echo $? >> "$HACKMAC_DATA_DIR/direct.txt"
osascript -e "do shell script \\"'$HACKMAC_MAC' find --app com.apple.Notes --id\\"" > "$HACKMAC_DATA_DIR/nested.txt" 2>&1
echo done > "$HACKMAC_DATA_DIR/done.txt"
sleep 30
`);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    schema: 1, id: ID, version: '1', author: { name: 'me', signature: null }, hackmac: { min: '0.1.0' },
    name: '메모 누르기', icon: '🖱️', tagline: '메모의 버튼을 누른다', usage: ['저절로 돈다'],
    triggers: [{ kind: 'login', script: 'scripts/x.sh', name: '시작' }],
    capabilities: { mac: '>=1' }, permissions: { network: [], automation: [], accessibility: false, fullDiskAccess: false, control: ['com.apple.Notes'] },
    settings: [], secrets: [], references: [],
  }));
  writeFileSync(join(userData, 'apps', ID, 'current'), '1\n');
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ schema: 1, enabled: [ID], hotkeys: {}, hotkeysPrevious: {}, appSettings: {}, theme: 'system', engine: null }));
};
const data = (f: string) => join(handle!.userData, 'apps', ID, 'data', f);
const enabled = () => (JSON.parse(readFileSync(join(handle!.userData, 'settings.json'), 'utf8')) as { enabled: string[] }).enabled;

test('허락한 앱의 스크립트만 조작할 수 있고, 같은 소켓에 붙은 바깥 프로그램은 거절된다', async () => {
  handle = await launchApp({ claude: 'in', seed, env: { HACKMAC_E2E_MAC: 'yes' } });
  await expect.poll(() => existsSync(data('done.txt')), { timeout: 20_000 }).toBe(true);
  const direct = readFileSync(data('direct.txt'), 'utf8');
  expect(direct).toContain('my.mac:find');
  expect(direct.trim().endsWith('0')).toBe(true);
  expect(readFileSync(data('nested.txt'), 'utf8').trim()).toBe('e1');

  // 이 시험 프로세스는 HackMac이 띄운 스크립트가 아니다. 소켓 자리와 앱 폴더를 다 알아도 안 된다
  const outside = await new Promise<{ code: unknown; err: string }>((resolve) =>
    execFile('resources/bin/hackmac-mac', ['find', '--app', 'com.apple.Notes'], { env: { PATH: '/usr/bin:/bin', HACKMAC_POPUP_SOCK: readFileSync(data('sock.txt'), 'utf8').trim(), HACKMAC_DATA_DIR: data('') } }, (e, _out, err) => resolve({ code: e?.code ?? 0, err })));
  expect(outside.code).toBe(3);
  expect(outside.err).toContain('HackMac 앱의 스크립트에서만');

  // 원장에는 무엇을 했는지만 남는다
  const dir = join(handle.userData, 'ledger');
  const runs = readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n')).filter((l) => l.includes('"mac.run"')).map((l) => JSON.parse(l) as Record<string, unknown>);
  expect(runs).toHaveLength(2);
  expect(runs[0]).toMatchObject({ appId: ID, cmd: 'find', target: 'com.apple.Notes', ok: true });
});

test('허락하지 않으면 켜지지 않고 스크립트도 돌지 않는다', async () => {
  handle = await launchApp({ claude: 'in', seed, env: { HACKMAC_E2E_MAC: 'no' } });
  await expect.poll(enabled, { timeout: 15_000 }).toEqual([]);
  await expect(handle.page.locator('.service-card', { hasText: '메모 누르기' }).locator('.status-pill-active')).toHaveCount(0);
  expect(existsSync(data('done.txt'))).toBe(false);
});

test('허락을 기다리는 동안 여러 번 켜도 허락 창은 한 번만 뜨고, 기다리는 중임이 보인다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hackmac-consent-'));
  const asked = () => (existsSync(join(dir, 'asked')) ? readFileSync(join(dir, 'asked'), 'utf8').trim().split('\n').length : 0);
  const seedOff = (userData: string) => {
    seed(userData);
    const f = join(userData, 'settings.json');
    writeFileSync(f, JSON.stringify({ ...(JSON.parse(readFileSync(f, 'utf8')) as object), enabled: [] }));
  };
  handle = await launchApp({ claude: 'in', seed: seedOff, env: { HACKMAC_E2E_MAC: dir } });
  const { page } = handle;
  const card = page.locator('.service-card', { hasText: '메모 누르기' });
  for (let i = 0; i < 3; i++) await card.click();
  await expect(card).toContainText('허락 기다리는 중');
  // 창을 닫았다 다시 열면 화면은 기다리던 것을 잊는다. 그때 또 눌러도 메인 프로세스가 같은 답을 쓴다
  await page.reload();
  await card.click();
  await expect(card).toContainText('허락 기다리는 중');
  await page.locator(`[data-card-details="${ID}"]`).click();
  await expect(page.locator('.detail-actions .toggle-button')).toHaveText('허락 기다리는 중');
  await expect(page.locator('.detail-actions .toggle-button')).toBeDisabled();
  expect(asked()).toBe(1);

  writeFileSync(join(dir, 'answer'), 'yes');
  await expect(page.locator('.detail-actions .toggle-button')).toContainText('켜짐');
  expect(enabled()).toEqual([ID]);
  expect(asked()).toBe(1);
});

test('거절한 뒤 다시 켜면 다시 묻는다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hackmac-consent-'));
  writeFileSync(join(dir, 'answer'), 'no');
  handle = await launchApp({ claude: 'in', seed, env: { HACKMAC_E2E_MAC: dir } });
  await expect.poll(enabled, { timeout: 15_000 }).toEqual([]);
  const card = handle.page.locator('.service-card', { hasText: '메모 누르기' });
  await card.click();
  await expect.poll(() => readFileSync(join(dir, 'asked'), 'utf8')).toBe('1\n1\n');
  await expect(card).toContainText('눌러서 켜기');
});
