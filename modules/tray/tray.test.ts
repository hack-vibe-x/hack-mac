import { beforeEach, describe, expect, it } from 'vitest';
import { TRAY_LIMITS, TrayHub, type TrayState } from './tray.ts';

let shown: Map<string, TrayState>;
let hub: TrayHub;
let clock: number;
beforeEach(() => {
  shown = new Map();
  clock = 1000;
  hub = new TrayHub({ show: (id, _n, s) => void shown.set(id, s), hide: (id) => void shown.delete(id) }, () => clock);
});
const on = (id = 'my.a') => { hub.attach(id, '앱', '📈'); return hub.tokenFor(id); };

describe('TrayHub', () => {
  it('켜면 첫 값이 오기 전에도 앱 아이콘이 보인다', () => {
    on();
    expect(shown.get('my.a')).toMatchObject({ icon: '📈', title: '', updatedAt: null });
  });

  it('set은 전체를 바꾸고, 아이콘을 안 주면 앱 아이콘을 쓴다', () => {
    const token = on();
    expect(hub.handle({ op: 'set', token, icon: '🟢', title: '3', items: [{ type: 'action', id: 'stop-1', label: '종료' }] })).toEqual({ ok: true });
    expect(shown.get('my.a')).toMatchObject({ icon: '🟢', title: '3', updatedAt: 1000, items: [{ id: 'stop-1' }] });
    hub.handle({ op: 'set', token, title: '4' });
    expect(shown.get('my.a')).toMatchObject({ icon: '📈', title: '4', items: [] });
    hub.handle({ op: 'clear', token });
    expect(shown.get('my.a')).toMatchObject({ icon: '📈', title: '' });
  });

  it('앱끼리 섞이지 않고, 모르는 표는 거절한다', () => {
    const a = on('my.a');
    const b = on('my.b');
    expect(a).not.toBe(b);
    hub.handle({ op: 'set', token: b, title: 'B' });
    expect(shown.get('my.a')!.title).toBe('');
    expect(hub.handle({ op: 'set', token: 'x', title: '가짜' })).toMatchObject({ ok: false });
    expect(hub.handle({ op: 'set', title: '표 없음' })).toMatchObject({ ok: false });
    expect(hub.handle(null)).toMatchObject({ ok: false });
  });

  it('끈 뒤에 아직 돌던 스크립트가 항목을 되살리지 못하고, 다시 켜면 표가 바뀐다', () => {
    const token = on();
    hub.detach('my.a');
    expect(shown.has('my.a')).toBe(false);
    expect(hub.handle({ op: 'set', token, title: '유령' })).toMatchObject({ ok: false });
    expect(shown.has('my.a')).toBe(false);
    expect(on()).not.toBe(token);
    expect(hub.handle({ op: 'set', token, title: '유령' })).toMatchObject({ ok: false });
  });

  it('앱이 멈추면 옛 값 대신 멈췄다고 보이고, 새 값이 오면 풀린다', () => {
    const token = on();
    hub.handle({ op: 'set', token, title: '71,500' });
    hub.fail('my.a', '멈춤');
    expect(shown.get('my.a')).toMatchObject({ title: '⚠️', problem: '멈춤' });
    hub.handle({ op: 'set', token, title: '71,600' });
    expect(shown.get('my.a')).toMatchObject({ title: '71,600', problem: null });
  });

  it('긴 글자는 눈에 보이는 글자 단위로 자르고 줄바꿈을 없앤다', () => {
    const token = on();
    hub.handle({ op: 'set', token, icon: '👨‍👩‍👧', title: `가\n나${'👍🏽'.repeat(30)}` });
    const s = shown.get('my.a')!;
    expect(s.icon).toBe('👨‍👩‍👧');
    expect(s.title.startsWith('가 나👍🏽')).toBe(true);
    expect([...new Intl.Segmenter('ko').segment(s.title)]).toHaveLength(TRAY_LIMITS.title);
    expect(s.title.endsWith('👍🏽…')).toBe(true);
  });

  it('넘친 메뉴는 몇 개가 빠졌는지 알린다', () => {
    const token = on();
    hub.handle({ op: 'set', token, items: Array.from({ length: 33 }, (_, i) => ({ type: 'info', label: `${i}` })) });
    const items = shown.get('my.a')!.items;
    expect(items).toHaveLength(TRAY_LIMITS.items + 1);
    expect(items.at(-1)).toEqual({ type: 'info', label: '외 3개' });
  });

  it('잘못된 메뉴는 이유와 함께 거절하고 화면은 그대로 둔다', () => {
    const token = on();
    hub.handle({ op: 'set', token, title: '그대로' });
    const sub = { type: 'submenu', label: 'a', items: [{ type: 'submenu', label: 'b', items: [] }] };
    for (const items of ['x', [null], [{ type: 'action', id: 'a b', label: 'x' }], [{ type: 'action', id: 'ok', label: '' }], [{ type: 'nope', label: 'x' }], [sub]]) {
      expect(hub.handle({ op: 'set', token, title: '바뀜', items }), JSON.stringify(items)).toMatchObject({ ok: false });
    }
    expect(shown.get('my.a')!.title).toBe('그대로');
  });
});
