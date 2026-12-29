/**
 * 앱의 메뉴바 항목을 실제로 그린다(modules/tray/tray.ts의 TrayPort). 앱마다 Tray 하나.
 * 메뉴는 누를 때 그 순간의 값으로 만든다 — 열어 둔 메뉴를 갱신이 와서 바꾸면 사용자가 다른 줄을 누르게 된다.
 */
import { Menu, nativeImage, Tray, type MenuItemConstructorOptions } from 'electron';
import type { TrayItem, TrayPort, TrayState } from '../modules/tray/tray';

export interface AppTrayHandlers {
  onAction: (appId: string, actionId: string) => void;
  onOpenMain: () => void;
}

const clock = (ms: number): string => new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });

export function trayMenuTemplate(appId: string, name: string, s: TrayState, h: AppTrayHandlers): MenuItemConstructorOptions[] {
  const toItem = (it: TrayItem): MenuItemConstructorOptions => {
    switch (it.type) {
      case 'separator': return { type: 'separator' };
      case 'info': return { label: it.label, enabled: false };
      case 'submenu': return { label: it.label, submenu: it.items.map(toItem) };
      case 'action': return { label: it.label, click: () => h.onAction(appId, it.id) };
    }
  };
  const status = s.problem ?? (s.updatedAt === null ? '첫 값을 기다리는 중' : `${clock(s.updatedAt)}에 갱신`);
  return [
    ...(s.items.length ? [...s.items.map(toItem), { type: 'separator' } as const] : []),
    { label: `${name} · ${status}`, enabled: false },
    { label: 'HackMac 열기', click: h.onOpenMain },
  ];
}

export class AppTrays implements TrayPort {
  private readonly items = new Map<string, { tray: Tray; name: string; state: TrayState }>();

  constructor(private readonly h: AppTrayHandlers) {}

  show(appId: string, name: string, state: TrayState): void {
    let it = this.items.get(appId);
    if (!it) {
      const tray = new Tray(nativeImage.createEmpty());
      it = { tray, name, state };
      this.items.set(appId, it);
      const open = () => tray.popUpContextMenu(Menu.buildFromTemplate(this.template(appId)));
      tray.on('click', open);
      tray.on('right-click', open);
    }
    it.state = state;
    // 숫자 폭을 고정한다. 값이 바뀔 때마다 옆 항목이 밀리지 않게
    it.tray.setTitle([state.icon, state.title].filter(Boolean).join(' '), { fontType: 'monospacedDigit' });
    it.tray.setToolTip(state.tooltip || name);
  }

  hide(appId: string): void {
    this.items.get(appId)?.tray.destroy();
    this.items.delete(appId);
  }

  template(appId: string): MenuItemConstructorOptions[] {
    const it = this.items.get(appId);
    return it ? trayMenuTemplate(appId, it.name, it.state, this.h) : [];
  }

  /** E2E용: 메뉴바는 Playwright가 못 보므로 실제 Tray에 적힌 글자를 돌려준다 */
  titleOf(appId: string): string | null {
    return this.items.get(appId)?.tray.getTitle() ?? null;
  }
}
