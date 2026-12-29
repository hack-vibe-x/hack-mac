/**
 * 능력 `mac`의 HackMac 쪽. 스크립트의 요청이 어느 앱 것인지 확인해 조작 도우미(resources/native/mac-helper)에 넘긴다.
 * 허락은 도우미가 자기 창으로 묻고 자기가 간직한다. 여기의 allowed는 켜기 전에 바로 답하려고 옮겨 적어 둔 것일 뿐이다.
 *
 * 조작은 한 번에 앱 하나만. 하는 동안 메뉴바에 이름을 보이고, ⌃⌥⎋를 누르면 그 앱의 스크립트까지 끊는다.
 */
import { app, dialog, globalShortcut, Notification, shell } from 'electron';
import fs from 'node:fs';
import type { Socket } from 'node:net';
import path from 'node:path';
import { macError, parseMacRequest, type MacReply, type MacScope } from '../shared/mac';
import type { AppManifest } from '../shared/manifest';
import { macScope, type Platform } from '../modules/platform/platform';
import { readPackage } from '../modules/store/store';
import { appLog, describeError, serviceTag } from './log';
import { native } from './native';
import { profile, vaultPath } from './vault';

/** 배포본은 보호 폴더가 있을 때(macOS 15+)만. 개발 실행에서는 도우미에 닿지 않지만 만들고 검증할 수는 있다 */
export const macSupported = !app.isPackaged || vaultPath() !== null;
/** build/launchd/의 파일 이름 */
const SERVICE = 'co.imaginefutures.hackmac.control.plist';
const STOP_KEY = 'Control+Alt+Escape';
/** 마지막 조작 뒤 이만큼은 같은 앱이 이어서 하는 것으로 본다 [시작값] */
const HOLD_MS = 3_000;
const TURN_TIMEOUT_MS = 30_000;

type Reply = { ok?: boolean; error?: string; code?: string; result?: unknown; value?: boolean; accessibility?: boolean; screen?: boolean };

/** E2E 전용: 도우미 대신 답한다. yes면 허락한 것으로, no면 거절한 것으로. 폴더 경로면 창이 뜰 때마다 asked에 한 줄 적고 answer가 생길 때까지 기다린다 */
const fake = !app.isPackaged ? process.env.HACKMAC_E2E_MAC : undefined;
const fakeConsent = async (dir: string): Promise<Reply> => {
  fs.appendFileSync(path.join(dir, 'asked'), '1\n');
  const answer = path.join(dir, 'answer');
  while (!fs.existsSync(answer)) await new Promise((r) => setTimeout(r, 50));
  return { ok: true, value: fs.readFileSync(answer, 'utf8') === 'yes' };
};
const request = (r: Record<string, unknown>): Promise<Reply | null> => {
  if (fake?.startsWith('/')) {
    if (r.op === 'consented') return Promise.resolve({ ok: true, value: false });
    if (r.op === 'consent') return fakeConsent(fake);
  }
  if (fake) return Promise.resolve({ ok: true, value: fake === 'yes', accessibility: true, screen: true, ...(r.op === 'run' ? { result: [{ id: 'e1', text: `${String(r.app)}:${String(r.cmd)}` }] } : {}) });
  return new Promise((resolve) => native.control(JSON.stringify(r), (reply) => {
    try { resolve(reply === null ? null : (JSON.parse(reply) as Reply)); } catch { resolve(null); }
  }));
};

export class MacHost {
  private readonly allowed = new Map<string, MacScope>();
  private owner: { appId: string; name: string; calls: number } | null = null;
  private release: NodeJS.Timeout | null = null;

  /** onActive: 조작을 시작한 앱의 이름, 끝나면 null */
  constructor(private readonly platform: () => Platform, private readonly onActive: (name: string | null) => void) {}

  controlAllowed = (appId: string, want: MacScope): boolean => {
    const have = this.allowed.get(appId);
    return !!have && want.control.every((x) => have.control.includes(x)) && want.screen.every((x) => have.screen.includes(x));
  };

  private manifest(appId: string): AppManifest | null {
    const dir = this.platform().store.currentDir(appId);
    const r = dir ? readPackage(dir) : null;
    return r?.ok ? r.manifest : null;
  }

  /** 도우미를 launchd에 올린다. 사용자가 시스템 설정에서 꺼 두었으면 false */
  private register(): boolean {
    if (fake) return true;
    if (!app.isPackaged) return false;
    const status = () => app.getLoginItemSettings({ type: 'agentService', serviceName: SERVICE }).status;
    if (status() !== 'enabled') app.setLoginItemSettings({ openAtLogin: true, type: 'agentService', serviceName: SERVICE });
    appLog.info('mac', `도우미 등록 상태: ${status()}`);
    return status() === 'enabled';
  }

  private starting: Promise<boolean> | null = null;
  /** HackMac이 뜬 뒤 처음 쓸 때 한 번: 올리고, 업데이트 전부터 돌던 것이면 새로 뜨게 한다 */
  private start(): Promise<boolean> {
    this.starting ??= (async () => {
      if (!macSupported || !this.register()) return false;
      if (!fake) {
        await request({ op: 'restart' });
        await new Promise((r) => setTimeout(r, 500));
      }
      return (await request({ op: 'status' }))?.ok === true;
    })().then((ok) => {
      if (!ok) this.starting = null;
      return ok;
    });
    return this.starting;
  }

  private readonly asking = new Map<string, Promise<boolean>>();
  /**
   * 이미 허락했는지 확인하고, 아니면 묻는다. 허락됐으면 켤 수 있다. 권한이 꺼져 있으면 macOS의 안내 창도 띄운다.
   * 답을 기다리는 동안 같은 것을 또 물으면 창을 더 띄우지 않고 그 답을 함께 쓴다. 조작할 대상이 달라졌으면 다른 물음이다.
   */
  ask = (appId: string): Promise<boolean> => {
    const m = this.manifest(appId);
    if (!m?.capabilities.mac) return Promise.resolve(true);
    const scope = macScope(m);
    const key = JSON.stringify([appId, scope.control, scope.screen]);
    const waiting = this.asking.get(key);
    if (waiting) return waiting;
    const p = this.askOnce(appId, m, scope).finally(() => this.asking.delete(key));
    this.asking.set(key, p);
    return p;
  };

  private async askOnce(appId: string, m: AppManifest, scope: MacScope): Promise<boolean> {
    if (!(await this.start())) {
      appLog.warn('mac', `${serviceTag(appId)} 도우미를 쓸 수 없음`);
      if (app.isPackaged && macSupported) await this.explainDisabled();
      return false;
    }
    const known = await request({ op: 'consented', app: appId, ...scope });
    const yes = known?.value === true || (await request({ op: 'consent', app: appId, name: m.name, ...scope }))?.value === true;
    appLog.info('mac', `${serviceTag(appId)} 조작 허락: ${yes ? '됨' : '안 됨'}`);
    if (!yes) return false;
    this.allowed.set(appId, scope);
    const st = await request({ op: 'status' });
    const need = { accessibility: !st?.accessibility, screen: scope.screen.length > 0 && !st?.screen };
    if (need.accessibility || need.screen) {
      appLog.info('mac', `도우미 권한 요청: ${JSON.stringify(need)}`);
      await request({ op: 'ask-permission', ...need });
    }
    return true;
  }

  private async explainDisabled(): Promise<void> {
    app.focus({ steal: true });
    const { response } = await dialog.showMessageBox({
      type: 'info',
      message: '조작 도우미를 켜 주세요',
      detail: '다른 앱을 조작하는 앱은 ‘HackMac 조작 도우미’가 있어야 켜져요. 시스템 설정 > 일반 > 로그인 항목 및 확장 프로그램에서 HackMac을 허용한 뒤 다시 켜 주세요.',
      buttons: ['설정 열기', '닫기'],
      cancelId: 1,
    });
    if (response === 0) void shell.openExternal('x-apple.systempreferences:com.apple.LoginItems-Settings.extension');
  }

  /** 지운 앱의 허락을 거둔다. 나중에 같은 id로 들어온 앱이 물려받지 않게 */
  forget = (appId: string): void => {
    this.allowed.delete(appId);
    void this.start().then((ok) => (ok ? request({ op: 'forget', app: appId }) : null));
  };

  /** 소켓으로 온 조작 요청 하나. 누가 보냈는지는 상대 프로세스의 세션으로 안다(표를 훔쳐도 소용없다) */
  async handle(raw: unknown, socket: Socket): Promise<MacReply> {
    const fd = (socket as unknown as { _handle?: { fd?: number } })._handle?.fd ?? -1;
    const session = native.peerSession(fd);
    const appId = session === null ? null : this.platform().runner.appOfSession(session);
    if (!appId) {
      appLog.warn('mac', '어느 앱의 스크립트인지 알 수 없는 조작 요청을 거절함');
      return macError('refused', '켜져 있는 HackMac 앱의 스크립트에서만 쓸 수 있어요');
    }
    const m = this.manifest(appId);
    if (!m?.capabilities.mac || !this.controlAllowed(appId, macScope(m))) return macError('refused', '이 앱은 다른 앱을 조작하도록 허락받지 않았어요');
    const r = parseMacRequest(raw);
    if (!r.ok) return r.reply;
    if (!(await this.takeTurn(appId, m.name))) return macError('failed', '다른 앱이 조작하는 중이에요');
    try {
      const reply = await request({ op: 'run', app: appId, cmd: r.cmd, args: r.args });
      // 화면 글자·넣은 글은 남기지 않는다. 무엇을 눌렀는지만 남긴다
      const pressed = r.cmd === 'press' ? (reply?.result as { title?: unknown } | undefined)?.title : undefined;
      this.platform().ledger.append({ kind: 'mac.run', appId, cmd: r.cmd, target: r.args.app ?? null, ok: reply?.ok === true, ...(typeof pressed === 'string' ? { pressed: pressed.slice(0, 40) } : {}), ...(reply?.code ? { code: reply.code } : {}) });
      if (!reply) return macError('failed', '조작 도우미가 답하지 않아요');
      return reply.ok ? { ok: true, result: reply.result ?? null } : macError(reply.code ?? 'failed', reply.error ?? '하지 못했어요');
    } finally {
      this.endTurn(appId);
    }
  }

  private async takeTurn(appId: string, name: string): Promise<boolean> {
    const until = Date.now() + TURN_TIMEOUT_MS;
    while (this.owner && this.owner.appId !== appId) {
      if (Date.now() > until) return false;
      await new Promise((r) => setTimeout(r, 200));
    }
    if (this.release) clearTimeout(this.release);
    this.release = null;
    if (this.owner) this.owner.calls++;
    else {
      this.owner = { appId, name, calls: 1 };
      if (!globalShortcut.register(STOP_KEY, () => this.stop())) appLog.warn('mac', '멈춤 단축키를 등록하지 못함');
      this.onActive(name);
    }
    return true;
  }

  private endTurn(appId: string): void {
    if (this.owner?.appId !== appId || --this.owner.calls > 0) return;
    this.release = setTimeout(() => this.idle(), HOLD_MS);
  }

  private idle(): void {
    if (this.release) clearTimeout(this.release);
    this.release = null;
    this.owner = null;
    globalShortcut.unregister(STOP_KEY);
    this.onActive(null);
  }

  /** 사용자가 멈춤을 눌렀다: 하던 조작을 멈추고 그 앱의 스크립트를 끊는다. 상주 앱은 다시 뜨므로 끈다 */
  stop = (): void => {
    const o = this.owner;
    if (!o) return;
    void request({ op: 'stop' });
    const p = this.platform();
    if (p.runner.isResidentRunning(o.appId)) void p.disable(o.appId).catch((err) => appLog.error('mac', `끄기 실패: ${describeError(err)}`));
    p.runner.killApp(o.appId);
    p.ledger.append({ kind: 'mac.stopped', appId: o.appId });
    appLog.info('mac', `${serviceTag(o.appId)} 사용자가 조작을 멈춤`);
    this.idle();
    new Notification({ title: `${o.name}의 조작을 멈췄어요`, body: '하던 일이 중간에 끝났을 수 있어요. 결과를 확인해 주세요.' }).show();
  };
}

/** 시험용 프로필은 끝날 때 등록을 거둔다(설치된 HackMac의 등록 자리를 차지하지 않게) */
export function releaseTestHelper(): void {
  if (app.isPackaged && profile) app.setLoginItemSettings({ openAtLogin: false, type: 'agentService', serviceName: SERVICE });
}
