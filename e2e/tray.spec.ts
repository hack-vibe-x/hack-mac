import { expect, test } from '@playwright/test';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchApp, type AppHandle } from './helpers';

// 메뉴바 능력을 끝까지: 앱 스크립트 → resources/bin/hackmac-tray → 소켓 → 실제 Tray에 적힌 글자 → 메뉴 누르기 → action 스크립트.
// Playwright는 메뉴바를 못 보므로 electron/main.ts가 E2E에서만 내놓는 __hackmacAppTrays로 실제 Tray와 메뉴를 읽는다.

type Item = { label?: string; enabled?: boolean; submenu?: Item[]; click?: () => void };
type Trays = { titleOf(id: string): string | null; template(id: string): Item[] };

const ID = 'my.tray';
let handle: AppHandle | null = null;
test.afterEach(async () => {
  await handle?.cleanup();
  handle = null;
});

const seed = (userData: string) => {
  const dir = join(userData, 'apps', ID, 'v1');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  const script = (name: string, body: string) => {
    writeFileSync(join(dir, 'scripts', name), `#!/bin/zsh\n${body}`);
    chmodSync(join(dir, 'scripts', name), 0o755);
  };
  // 상주는 소켓이 열리기 전에 먼저 돌 수 있다 — 다시 붙는지까지 함께 본다
  script('watch.sh', '"$HACKMAC_TRAY" set --icon 🟢 --title "2" --submenu "쇼핑몰 · 3000" --item stop-3000 "종료" --end --separator --info "맥 전체 CPU 12%" || echo "실패 $?"\nwhile true; do echo HACKMAC_HEARTBEAT; sleep 1; done\n');
  script('act.sh', 'echo "판단: $HACKMAC_ACTION"\nprint -r -- "$HACKMAC_ACTION" > "$HACKMAC_DATA_DIR/action.txt"\n"$HACKMAC_TRAY" set --icon 🟢 --title "1"\n');
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    schema: 1, id: ID, version: '1', author: { name: 'me', signature: null }, hackmac: { min: '0.1.0' },
    name: '서버 보기', icon: '🖥️', tagline: '메뉴바에서 서버를 본다', usage: ['아이콘을 누른다'],
    triggers: [{ kind: 'resident', script: 'scripts/watch.sh', heartbeat: 10 }, { kind: 'action', script: 'scripts/act.sh', name: '메뉴 동작' }],
    capabilities: { tray: '>=1' }, permissions: { network: [], automation: [], accessibility: false, fullDiskAccess: false },
    settings: [], secrets: [], references: [],
  }));
  writeFileSync(join(userData, 'apps', ID, 'current'), '1\n');
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ schema: 1, enabled: [ID], hotkeys: {}, hotkeysPrevious: {}, appSettings: {}, theme: 'system', engine: null }));
};

const title = () => handle!.app.evaluate((_e, id) => (globalThis as unknown as { __hackmacAppTrays: Trays }).__hackmacAppTrays.titleOf(id), ID);

test('메뉴바: 켜진 앱의 글자가 보이고, 메뉴를 누르면 스크립트가 돌아 글자가 바뀌고, 끄면 사라진다', async () => {
  handle = await launchApp({ claude: 'in', seed });
  await expect.poll(title, { timeout: 15_000 }).toBe('🟢 2');

  const labels = await handle.app.evaluate((_e, id) => {
    const t = (globalThis as unknown as { __hackmacAppTrays: Trays }).__hackmacAppTrays.template(id);
    return { top: t.map((x) => x.label ?? '-'), sub: t[0].submenu!.map((x) => x.label), infoEnabled: t[2].enabled };
  }, ID);
  expect(labels.top.slice(0, 4)).toEqual(['쇼핑몰 · 3000', '-', '맥 전체 CPU 12%', '-']);
  expect(labels.top[4]).toMatch(/^서버 보기 · \d{2}:\d{2}에 갱신$/);
  expect(labels.top[5]).toBe('HackMac 열기');
  expect(labels.sub).toEqual(['종료']);
  expect(labels.infoEnabled).toBe(false);

  await handle.app.evaluate((_e, id) => {
    (globalThis as unknown as { __hackmacAppTrays: Trays }).__hackmacAppTrays.template(id)[0].submenu![0].click!();
  }, ID);
  await expect.poll(title, { timeout: 15_000 }).toBe('🟢 1');
  expect(readFileSync(join(handle.userData, 'apps', ID, 'data', 'action.txt'), 'utf8')).toBe('stop-3000\n');

  // 화면이 쓰는 것과 같은 통로로 끈다
  await handle.page.locator(`[data-card-details="${ID}"]`).click();
  await handle.page.locator('.toggle-button.is-active').click();
  await expect.poll(title, { timeout: 10_000 }).toBe(null);
});
