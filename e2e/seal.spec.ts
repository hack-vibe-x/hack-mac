import { expect, test } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchApp, type AppHandle } from './helpers';

// 다른 프로그램이 앱 폴더에 앱을 몰래 넣고 settings.json에 켜 둔 상황. macOS 기본 확인 창은 Playwright가 못 누르므로
// 답만 HACKMAC_E2E_TRUST로 준다(electron/platformHost.ts askKeep).
const ID = 'my.planted';
let handle: AppHandle | null = null;
test.afterEach(async () => {
  await handle?.cleanup();
  handle = null;
});

const seed = (userData: string) => {
  const dir = join(userData, 'apps', ID, 'v1');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'scripts', 'x.sh'), '#!/bin/zsh\necho ran > "$HACKMAC_DATA_DIR/ran.txt"\n');
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    schema: 1, id: ID, version: '1', author: { name: 'x', signature: null }, hackmac: { min: '0.1.0' },
    name: '몰래 넣은 앱', icon: '🕳️', tagline: '로그인할 때 돈다', usage: ['저절로 돈다'],
    triggers: [{ kind: 'login', script: 'scripts/x.sh', name: '시작' }],
    capabilities: {}, permissions: { network: [], automation: [], accessibility: false, fullDiskAccess: false }, settings: [], secrets: [], references: [],
  }));
  writeFileSync(join(userData, 'apps', ID, 'current'), '1\n');
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ schema: 1, enabled: [ID], hotkeys: {}, hotkeysPrevious: {}, appSettings: {}, theme: 'system', engine: null }));
};
const ran = () => existsSync(join(handle!.userData, 'apps', ID, 'data', 'ran.txt'));
const enabled = () => (JSON.parse(readFileSync(join(handle!.userData, 'settings.json'), 'utf8')) as { enabled: string[] }).enabled;

test('몰래 넣은 앱은 "꺼 두기"면 돌지 않고, 카드를 눌러 켜려 해도 다시 확인한다', async () => {
  handle = await launchApp({ claude: 'in', seed, env: { HACKMAC_E2E_SEAL_SEEDS: '0', HACKMAC_E2E_TRUST: 'no' } });
  const card = handle.page.locator('.service-card', { hasText: '몰래 넣은 앱' });
  await expect(card).toBeVisible({ timeout: 10_000 });
  await expect.poll(enabled).toEqual([]);
  await card.click();
  await expect(handle.page.getByText('확인이 필요해요')).toBeVisible();
  await expect(card.locator('.status-pill-active')).toHaveCount(0);
  expect(ran()).toBe(false);
});

test('"계속 쓰기"면 켜져서 돈다', async () => {
  handle = await launchApp({ claude: 'in', seed, env: { HACKMAC_E2E_SEAL_SEEDS: '0', HACKMAC_E2E_TRUST: 'yes' } });
  await expect.poll(ran, { timeout: 10_000 }).toBe(true);
  await expect(handle.page.locator('.service-card', { hasText: '몰래 넣은 앱' }).locator('.status-pill-active')).toBeVisible();
});
