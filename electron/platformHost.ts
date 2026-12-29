/**
 * 실행 서버(Electron 메인)와 플랫폼 모듈(modules/platform)을 잇는 유일한 자리.
 * Electron만 할 수 있는 것(globalShortcut, 팝업 소켓 경로, 알림, "실행 중" 표시)을 여기서 주입하고,
 * 나머지(보관소·자리·실행기·원장·설정)는 Electron 없이 시험된 모듈이 맡는다.
 *
 * 렌더러 계약은 아직 v1(ServiceMeta)이다 — 화면을 새로 그리기 전까지 AppView를 ServiceMeta로 바꿔 준다.
 */
import { app, BrowserWindow, dialog, globalShortcut, Notification, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { Trigger } from '../shared/manifest';
import { MacHost, macSupported } from './macHost';
import type { ActivateResult, ServiceMeta, ThemePreference } from '../shared/types';
import { ensureDirs, Platform, type AppView, type HotkeyPort } from '../modules/platform/platform';
import type { RunResult } from '../modules/runner/runner';
import { SecretStore, type SecretCrypto } from '../modules/secrets/secrets';
import { readPackage } from '../modules/store/store';
import { Seals } from '../modules/store/seal';
import { cleanupOldLogs } from './exec-log';
import { appLog, describeError, serviceTag } from './log';
import { TrayHub } from '../modules/tray/tray';
import { AppTrays } from './appTray';
import { macWrapperPath, popupSocketPath, popupWrapperPath, servicesDir, trayWrapperPath } from './paths';
import { hideRunningStatus, showRunningStatus } from './popupWindow';

/** 이 HackMac이 가진 능력과 버전. 앱의 `capabilities: { popup: ">=1" }`가 여기와 맞춰진다 */
export const CAPABILITIES: Record<string, number> = { popup: 2, tray: 1, ...(macSupported ? { mac: 1 } : {}) };

const SETTINGS_FILE = 'settings.json';

/** v1 settings.json(`activeServiceIds`, `themePreference`)을 v2 모양으로 한 번 바꾼다. 이미 v2면 손대지 않는다 */
function migrateV1Settings(file: string): void {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return;
  }
  if (!raw || typeof raw !== 'object' || raw.schema === 1) return;
  const ids = Array.isArray(raw.activeServiceIds) ? (raw.activeServiceIds as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  const next = {
    schema: 1,
    enabled: ids.map((id) => `hackmac.${id}`),
    hotkeys: {},
    hotkeysPrevious: {},
    appSettings: {},
    theme: raw.themePreference ?? 'system',
    engine: null,
  };
  fs.copyFileSync(file, `${file}.v1`);
  fs.writeFileSync(file, JSON.stringify(next, null, 2));
  appLog.info('platform', `v1 설정을 v2로 옮김: ${ids.join(', ') || '(켜진 서비스 없음)'}`);
}

const electronHotkeys: HotkeyPort = {
  register: (accelerator, cb) => {
    try {
      return globalShortcut.register(accelerator, cb);
    } catch (err) {
      appLog.warn('hotkeys', `register 예외 — ${accelerator}: ${describeError(err)}`);
      return false;
    }
  },
  unregister: (accelerator) => globalShortcut.unregister(accelerator),
};

function notifyFailure(name: string, r: RunResult): void {
  if (r.success || r.blocked) return; // 성공은 스크립트 자신이 알린다. 봉인에 걸린 것은 askUntrusted가 묻는다
  const body = r.stderr.trim().slice(0, 200) || `문제가 생겼어요 (종료 코드 ${r.code ?? r.signal ?? '없음'})`;
  new Notification({ title: `⚠️ ${name} 실행에 실패했어요`, body }).show();
}

/** unconfirmed: 켜 두었지만 사용자가 확인해야 해서(봉인이 다름, 조작을 허락 안 함) 켜지 않은 앱들 */
export interface PlatformHost { platform: Platform; trays: TrayHub; appTrays: AppTrays; seals: Seals; mac: MacHost; unconfirmed: string[] }

export function createPlatform(o: { openMain: () => void; onControl: (name: string | null) => void }): PlatformHost {
  const userData = app.getPath('userData');
  const paths = {
    apps: path.join(userData, 'apps'),
    logs: app.getPath('logs'),
    ledger: path.join(userData, 'ledger'),
    settings: path.join(userData, SETTINGS_FILE),
  };
  ensureDirs(paths);
  migrateV1Settings(paths.settings);

  // 비밀값은 키체인이 쥔 키로 암호화해서 둔다(safeStorage). 쓸 수 없으면 저장을 거절한다
  const crypto: SecretCrypto = {
    available: () => safeStorage.isEncryptionAvailable(),
    encrypt: (plain) => safeStorage.encryptString(plain),
    decrypt: (cipher) => safeStorage.decryptString(cipher),
  };
  const secrets = new SecretStore(path.join(userData, 'secrets.json'), crypto);
  // macOS 14 이하에서는 dev와 배포본이 userData를 같이 쓰지만 키체인 키가 달라 서로의 봉인을 못 읽는다. 파일을 나눈다
  const seals = new Seals(path.join(userData, app.isPackaged ? 'seals.json' : 'seals.dev.json'), crypto);
  if (!app.isPackaged && process.env.HACKMAC_E2E_SEAL_SEEDS === '1') sealSeeds(userData, seals);

  const appTrays = new AppTrays({
    onOpenMain: o.openMain,
    onAction: (appId, action) => {
      appLog.info('platform', `${serviceTag(appId)} 메뉴 실행: ${action}`);
      void platform.runAction(appId, action);
    },
  });
  const trays = new TrayHub(appTrays);
  const mac = new MacHost(() => platform, o.onControl);

  const platform: Platform = new Platform({
    paths,
    secrets,
    seals,
    capabilities: CAPABILITIES,
    controlAllowed: mac.controlAllowed,
    askControl: mac.ask,
    capabilityEnv: (appId, m) => ({
      HACKMAC_POPUP: popupWrapperPath(),
      HACKMAC_POPUP_SOCK: popupSocketPath(),
      // 선언한 앱에만 표를 준다. 없으면 hackmac-tray가 이유를 말하고 끝난다
      ...(m.capabilities.tray ? { HACKMAC_TRAY: trayWrapperPath(), HACKMAC_APP_TOKEN: trays.tokenFor(appId) } : {}),
      ...(m.capabilities.mac ? { HACKMAC_MAC: macWrapperPath() } : {}),
    }),
    hotkeys: electronHotkeys,
    hackmacVersion: app.getVersion(),
    hooks: {
      onHotkeyRunStart: (appId, t) => {
        appLog.info('platform', `${serviceTag(appId)} 단축키 실행: ${t.name}`);
        showRunningStatus(`${t.name} 실행 중…`);
      },
      onHotkeyRunEnd: (appId, t, r) => {
        hideRunningStatus();
        appLog.info('platform', `${serviceTag(appId)} 단축키 실행 완료: ${t.name} — 성공=${r.success} 코드=${r.code ?? '없음'} 로그=${r.logPath}`);
        notifyFailure(t.name, r);
      },
      onActionRunEnd: (appId, t, action, r) => {
        appLog.info('platform', `${serviceTag(appId)} 메뉴 실행 완료: ${action} — 성공=${r.success} 코드=${r.code ?? '없음'} 로그=${r.logPath}`);
        notifyFailure(t.name, r);
      },
      onAppEnabled: (appId, m) => {
        if (m.capabilities.tray) trays.attach(appId, m.name, m.icon);
      },
      onAppDisabled: (appId) => trays.detach(appId),
      onAppRemoved: (appId, m) => {
        if (m?.capabilities.mac) mac.forget(appId);
      },
      onAppBlocked: (appId) => {
        appLog.warn('platform', `${serviceTag(appId)} 파일이 봉인과 달라 껐음`);
        void askUntrusted(platform, [appId]);
      },
    },
  });

  platform.subscribe((e) => {
    if (e.kind === 'resident.gaveup') trays.fail(e.appId, '여러 번 멈춰서 껐어요');
  });

  const bundled = platform.installBundledV1(servicesDir());
  if (bundled.installed.length) appLog.info('platform', `번들 서비스 설치: ${bundled.installed.join(', ')}`);
  for (const e of bundled.errors) appLog.error('platform', `번들 서비스 설치 실패: ${e}`);

  // 보관 기간 [시작값]: 실행 로그 14일(v1과 같음), 원장 90일(자가 유지보수가 지난 실패를 볼 수 있게 더 길게).
  void cleanupOldLogs(14).catch((err) => appLog.warn('platform', `실행 로그 정리 실패: ${describeError(err)}`));
  try {
    platform.ledger.prune(90);
  } catch (err) {
    appLog.warn('platform', `원장 정리 실패: ${describeError(err)}`);
  }

  const restored = platform.restore();
  appLog.info('platform', `복원: 켜짐 ${restored.enabled.length}개, 실패 ${restored.failed.length}개`);
  for (const f of restored.failed) appLog.warn('platform', `${serviceTag(f.id)} 복원 실패: ${f.reason}`);
  return { platform, trays, appTrays, seals, mac, unconfirmed: restored.failed.filter((f) => f.untrusted || f.needsControl).map((f) => f.id) };
}

/** E2E 전용: 시험이 미리 심은 앱과 수정본을 HackMac이 설치한 것으로 친다 */
function sealSeeds(userData: string, seals: Seals): void {
  const dirs = (p: string) => (fs.existsSync(p) ? fs.readdirSync(p).map((n) => [n, path.join(p, n)] as const) : []);
  for (const [id, dir] of dirs(path.join(userData, 'apps'))) for (const [v, vdir] of dirs(dir)) if (/^v\d+$/.test(v)) seals.seal(`app:${id}:${v}`, vdir);
  for (const [id, dir] of dirs(path.join(userData, 'maintenance', 'pending'))) {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as { appId: string };
    seals.seal(`fix:${id}:${meta.appId}`, path.join(dir, 'app'));
  }
}

/** 다시 뜬 뒤: 켜 두었던 앱 중 확인이 필요한 것을 물어서 켠다. 조작 허락은 도우미가 기억하므로 대개 묻지 않고 켜진다 */
export async function confirmRestored(h: PlatformHost): Promise<void> {
  const p = h.platform;
  await askUntrusted(p, h.unconfirmed.filter((id) => { const r = p.enable(id); return !r.ok && r.untrusted; }));
  for (const id of h.unconfirmed) {
    if (p.isEnabled(id) || !p.settings.get().enabled.includes(id)) continue;
    if (await h.mac.ask(id)) p.enable(id);
    else p.settings.update({ enabled: p.settings.get().enabled.filter((x) => x !== id) });
  }
  if (h.unconfirmed.length) for (const w of BrowserWindow.getAllWindows()) w.webContents.send('services:changed', null);
}

let asking: Promise<unknown> = Promise.resolve();
/**
 * 봉인이 맞지 않는 앱을 계속 쓸지 묻고, 쓴다면 봉인해서 켠다. 하나씩 차례로 묻는다.
 * 우리 팝업이 아니라 macOS 기본 창인 이유: 팝업은 소켓으로 누구나 띄울 수 있고 화면(렌더러)이 답을 준다. 이 답은 메인 프로세스만 받아야 한다.
 */
export function askUntrusted(p: Platform, ids: string[]): Promise<boolean> {
  if (!ids.length) return Promise.resolve(true);
  const next = asking.then(async () => {
    const waiting = ids.filter((id) => !p.isEnabled(id));
    if (!waiting.length) return true;
    const names = waiting.map((id) => {
      const dir = p.store.currentDir(id);
      const r = dir ? readPackage(dir) : null;
      return `${r?.ok ? r.manifest.name : '이름을 읽을 수 없는 앱'} (${id})`;
    });
    const keep = await askKeep(names);
    for (const id of waiting) {
      if (!keep || !p.trust(id)) p.distrust(id);
      else {
        const r = p.enable(id);
        if (!r.ok && !r.needsControl) appLog.warn('platform', `${serviceTag(id)} 확인했지만 켜지 못함: ${r.reason}`);
      }
      appLog.info('platform', `${serviceTag(id)} 확인 결과: ${keep ? '계속 쓰기' : '꺼 두기'}`);
    }
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('services:changed', null);
    return keep;
  });
  asking = next.catch((err) => appLog.error('platform', `앱 확인 창 실패: ${describeError(err)}`));
  return next;
}

async function askKeep(names: string[]): Promise<boolean> {
  if (!app.isPackaged && process.env.HACKMAC_E2E_TRUST) return process.env.HACKMAC_E2E_TRUST === 'yes';
  app.focus({ steal: true });
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    message: names.length === 1 ? '이 앱을 계속 쓸까요?' : `이 앱 ${names.length}개를 계속 쓸까요?`,
    detail: `${names.join('\n')}\n\nHackMac은 앱 파일이 몰래 바뀌지 않았는지 확인해요. 여기 적힌 앱은 확인 기록이 없거나, 설치한 뒤에 파일이 바뀌었어요.\n\nHackMac을 업데이트한 직후라면 한 번은 물어봐요. 직접 만들거나 설치한 앱이면 계속 쓰세요. 모르는 앱이면 꺼 두세요.`,
    buttons: ['꺼 두기', '계속 쓰기'],
    defaultId: 0,
    cancelId: 0,
  });
  return response === 1;
}

/** v1 렌더러가 읽는 모양으로. 단축키 열은 배정된 자리, 못 붙은 트리거는 hotkeyError */
export function toServiceMeta(v: AppView): ServiceMeta | null {
  const m = v.manifest;
  if (!m) return null;
  const problemFor = (name: string) => v.problems.find((p) => p.startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? null;
  const shortcuts = m.triggers
    .filter((t): t is Extract<Trigger, { kind: 'hotkey' }> => t.kind === 'hotkey')
    .map((t) => ({
      id: t.key,
      scriptPath: t.script,
      name: t.name,
      hotkey: v.hotkeys.find((h) => h.key === t.key)?.slot ?? null,
      description: t.description ?? null,
      hotkeyError: problemFor(t.name),
    }));
  return {
    id: v.id,
    name: m.name,
    tagline: m.tagline,
    icon: m.icon,
    accentColor: m.accentColor ?? '#5e5ce6',
    whatItIs: m.whatItIs ?? [],
    differentiators: m.differentiators ?? [],
    strengths: m.strengths ?? [],
    usage: m.usage,
    shortcuts,
    isActive: v.enabled,
    removable: v.removable,
  };
}

export function listServices(p: Platform): ServiceMeta[] {
  return p.list().map(toServiceMeta).filter((x): x is ServiceMeta => x !== null).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
}

export async function activateService(p: Platform, mac: MacHost, id: string): Promise<ActivateResult> {
  let r = p.enable(id);
  if (!r.ok && r.untrusted && (await askUntrusted(p, [id]))) r = p.enable(id);
  if (!r.ok && r.needsControl && (await mac.ask(id))) r = p.enable(id);
  if (!r.ok) {
    appLog.warn('platform', `${serviceTag(id)} 켜기 실패: ${r.reason}`);
    return { ok: false, errors: [{ shortcutId: id, name: id, message: r.reason }] };
  }
  for (const pr of r.problems) appLog.warn('platform', `${serviceTag(id)} ${pr}`);
  return { ok: r.problems.length === 0, errors: r.problems.map((message) => ({ shortcutId: id, name: id, message })) };
}

export function themeOf(p: Platform): ThemePreference {
  return p.settings.get().theme;
}
