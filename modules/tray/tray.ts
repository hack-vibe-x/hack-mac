/**
 * 앱마다 하나씩 갖는 메뉴바 항목(능력 `tray`). 무엇을 보여 줄지만 여기서 정하고, 그리는 것은 주입받는다(TrayPort) — Electron 없이 시험한다.
 *
 * 스크립트가 `"$HACKMAC_TRAY" set …`을 부르면 소켓(electron/popupServer.ts)을 거쳐 handle()로 온다.
 * 어느 앱이 불렀는지는 표(token)로 안다. 표는 앱이 켜져 있는 동안만 살아 있어서, 끄는 순간에 아직 돌던 스크립트가
 * 항목을 되살리지 못한다.
 *
 * set은 늘 전체를 바꾼다. 부분 수정이 없어서 마지막 set만 보면 지금 화면을 안다.
 */
import { randomBytes } from 'node:crypto';

export type TrayItem =
  | { type: 'action'; id: string; label: string }
  | { type: 'info'; label: string }
  | { type: 'separator' }
  | { type: 'submenu'; label: string; items: TrayItem[] };

export interface TrayState {
  icon: string;
  title: string;
  tooltip: string;
  items: TrayItem[];
  /** 앱이 마지막으로 보낸 때(ms). 아직 안 보냈으면 null */
  updatedAt: number | null;
  /** 앱이 멈춰 값을 믿을 수 없을 때의 안내 */
  problem: string | null;
}

export interface TrayPort {
  show(appId: string, appName: string, state: TrayState): void;
  hide(appId: string): void;
}

export type TrayReply = { ok: true } | { ok: false; error: string };

/** 시작값. 메뉴바는 좁고(노치), 긴 메뉴는 못 읽는다 */
export const TRAY_LIMITS = { icon: 2, title: 20, label: 80, items: 30 };
export const ACTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const segmenter = new Intl.Segmenter('ko', { granularity: 'grapheme' });
/** 줄바꿈을 없애고, 눈에 보이는 글자 단위로 자른다(이모지가 반으로 잘리지 않게) */
const clip = (v: unknown, max: number): string => {
  if (typeof v !== 'string') return '';
  const chars = [...segmenter.segment(v.replace(/\s+/g, ' ').trim())].map((s) => s.segment);
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const readItems = (raw: unknown, depth = 0): TrayItem[] | string => {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return '메뉴 항목은 목록이어야 함';
  const out: TrayItem[] = [];
  for (const it of raw) {
    if (!isObj(it)) return '메뉴 항목을 읽을 수 없음';
    if (it.type === 'separator') { out.push({ type: 'separator' }); continue; }
    const label = clip(it.label, TRAY_LIMITS.label);
    if (!label) return '메뉴 항목에 글자가 없음';
    if (it.type === 'info') out.push({ type: 'info', label });
    else if (it.type === 'action') {
      if (typeof it.id !== 'string' || !ACTION_ID_RE.test(it.id)) return `메뉴 항목 id는 영문·숫자·._:- 64자까지: '${String(it.id)}'`;
      out.push({ type: 'action', id: it.id, label });
    } else if (it.type === 'submenu') {
      if (depth > 0) return '하위 메뉴 안에 하위 메뉴를 넣을 수 없음';
      const items = readItems(it.items, depth + 1);
      if (typeof items === 'string') return items;
      out.push({ type: 'submenu', label, items });
    } else return `모르는 메뉴 항목 '${String(it.type)}'`;
  }
  // 넘친 것을 말없이 버리면 사용자는 전부 본 줄 안다
  return out.length > TRAY_LIMITS.items ? [...out.slice(0, TRAY_LIMITS.items), { type: 'info', label: `외 ${out.length - TRAY_LIMITS.items}개` }] : out;
};

interface Entry { name: string; defaultIcon: string; state: TrayState }

export class TrayHub {
  private readonly tokens = new Map<string, string>();
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly port: TrayPort, private readonly now: () => number = Date.now) {}

  /** 스크립트에 줄 표. 켜져 있는 동안 같은 값이다 */
  tokenFor(appId: string): string {
    for (const [token, id] of this.tokens) if (id === appId) return token;
    const token = randomBytes(16).toString('hex');
    this.tokens.set(token, appId);
    return token;
  }

  /** 앱을 켰다. 첫 값이 오기 전에도 아이콘을 띄워 켜진 것이 보이게 한다. 그 사이 온 값이 있으면 지킨다 */
  attach(appId: string, name: string, icon: string): void {
    if (this.entries.has(appId)) return;
    this.entries.set(appId, { name, defaultIcon: icon, state: this.blank(icon) });
    this.tokenFor(appId);
    this.draw(appId);
  }

  detach(appId: string): void {
    for (const [token, id] of this.tokens) if (id === appId) this.tokens.delete(token);
    if (this.entries.delete(appId)) this.port.hide(appId);
  }

  /** 앱이 스스로 못 돌게 됐다. 옛 값을 지금 값처럼 두지 않는다 */
  fail(appId: string, problem: string): void {
    const e = this.entries.get(appId);
    if (!e) return;
    e.state = { ...e.state, title: '⚠️', problem };
    this.draw(appId);
  }

  state(appId: string): TrayState | null {
    return this.entries.get(appId)?.state ?? null;
  }

  /** 소켓으로 온 요청 하나. 스크립트가 보낸 것이라 칸마다 따져 읽는다 */
  handle(raw: unknown): TrayReply {
    if (!isObj(raw) || typeof raw.token !== 'string') return { ok: false, error: '요청을 읽을 수 없음' };
    const appId = this.tokens.get(raw.token);
    const e = appId ? this.entries.get(appId) : undefined;
    if (!appId || !e) return { ok: false, error: '켜져 있는 앱이 아님' };
    if (raw.op === 'clear') {
      e.state = { ...this.blank(e.defaultIcon), updatedAt: this.now() };
    } else if (raw.op === 'set') {
      const items = readItems(raw.items);
      if (typeof items === 'string') return { ok: false, error: items };
      e.state = {
        icon: clip(raw.icon, TRAY_LIMITS.icon) || e.defaultIcon,
        title: clip(raw.title, TRAY_LIMITS.title),
        tooltip: clip(raw.tooltip, TRAY_LIMITS.label),
        items,
        updatedAt: this.now(),
        problem: null,
      };
    } else return { ok: false, error: `모르는 명령 '${String(raw.op)}'` };
    this.draw(appId);
    return { ok: true };
  }

  private blank(icon: string): TrayState {
    return { icon, title: '', tooltip: '', items: [], updatedAt: null, problem: null };
  }

  private draw(appId: string): void {
    const e = this.entries.get(appId)!;
    this.port.show(appId, e.name, e.state);
  }
}
