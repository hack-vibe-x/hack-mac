import { expect, test } from '@playwright/test';
import { launchApp, type AppHandle } from './helpers';

let handle: AppHandle | null = null;
test.afterEach(async () => {
  await handle?.cleanup();
  handle = null;
});

// 합성 키는 메뉴 단축키까지 닿지 않으므로 ⌘Q가 붙은 메뉴 항목을 찾아 누른다
test('⌘Q는 창만 닫고 HackMac은 계속 돈다. 완전히 끄는 항목에는 단축키가 없다', async () => {
  handle = await launchApp({ claude: 'in' });
  const closed = handle.page.waitForEvent('close');
  const r = await handle.app.evaluate(({ Menu, BrowserWindow }) => {
    const items = Menu.getApplicationMenu()!.items.flatMap((m) => m.submenu?.items ?? []);
    const q = items.filter((i) => /^(Cmd|Command|CmdOrCtrl|CommandOrControl)\+Q$/i.test(String(i.accelerator ?? '')) || i.role === 'quit');
    const win = BrowserWindow.getAllWindows()[0];
    win.focus();
    BrowserWindow.getFocusedWindow = () => win; // 화면 밖 창은 포커스를 받지 못할 수 있다
    q[0].click();
    return { q: q.map((i) => i.label), quit: items.filter((i) => i.label.includes('완전히 종료')).map((i) => i.accelerator ?? null) };
  });
  expect(r).toEqual({ q: ['창 닫기'], quit: [null] });
  await closed;
  expect(await handle.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
});
