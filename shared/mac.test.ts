import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FORBIDDEN_TARGETS, isForbiddenTarget, parseMacRequest, targetProblems } from './mac.ts';

describe('mac 능력', () => {
  it('금지 목록이 도우미(Swift)의 것과 같다', () => {
    const swift = readFileSync('resources/native/mac-helper/Consents.swift', 'utf8');
    const list = /static let forbidden: \[String\] = \[([\s\S]*?)\n  \]/.exec(swift)![1].replace(/\/\/.*$/gm, '');
    expect([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort()).toEqual([...FORBIDDEN_TARGETS].sort());
  });
  it('금지는 대소문자를 가리지 않고, HackMac 자신과 도우미도 막는다', () => {
    for (const id of ['com.apple.terminal', 'COM.APPLE.Passwords', 'co.imaginefutures.hackmac', 'co.imaginefutures.hackmac.control']) expect(isForbiddenTarget(id)).toBe(true);
    expect(isForbiddenTarget('com.apple.Notes')).toBe(false);
  });
  it('선언: 번들 id만', () => {
    expect(targetProblems('permissions.control', ['com.apple.Notes', 'com.kakao.KakaoTalkMac'])).toEqual([]);
    expect(targetProblems('c', ['메모', '*', 'com.apple.Terminal'])).toHaveLength(3);
    expect(targetProblems('c', 'com.apple.Notes')).toHaveLength(1);
  });
  it('요청: 아는 명령과 칸만 통과한다', () => {
    expect(parseMacRequest({ cmd: 'find', args: { app: 'a.b', title: '저장', limit: 3 } })).toEqual({ ok: true, cmd: 'find', args: { app: 'a.b', title: '저장', limit: 3 } });
    for (const r of [null, {}, { cmd: 'consent' }, { cmd: 'find', args: { scope: 'x' } }, { cmd: 'click', args: { x: '1' } }, { cmd: 'find', args: { app: 1 } }]) expect(parseMacRequest(r).ok).toBe(false);
  });
});
