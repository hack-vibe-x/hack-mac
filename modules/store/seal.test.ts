import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SecretCrypto } from '../secrets/secrets.ts';
import { digestPackage, Seals } from './seal.ts';

/** 키체인마다 다른 키. 다른 키로 감싼 것은 풀지 못한다 */
const crypto = (keychain: string): SecretCrypto => ({
  available: () => true,
  encrypt: (x) => Buffer.from(`${keychain}:${x}`),
  decrypt: (b) => { const t = b.toString(); if (!t.startsWith(`${keychain}:`)) throw new Error('못 푼다'); return t.slice(keychain.length + 1); },
});
let tmp: string;
let pkg: string;
const file = () => join(tmp, 'seals.json');
const open = (keychain = 'hackmac') => new Seals(file(), crypto(keychain));

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hackmac-seal-'));
  pkg = join(tmp, 'v1');
  mkdirSync(join(pkg, 'scripts'), { recursive: true });
  writeFileSync(join(pkg, 'manifest.json'), '{}');
  writeFileSync(join(pkg, 'scripts', 'a.sh'), 'echo a');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('Seals', () => {
  it('다시 열어도 맞고, 다른 자리로 옮기면 맞지 않는다', () => {
    open().seal('app:x:v1', pkg);
    expect(open().verify('app:x:v1', pkg)).toBe(true);
    expect(open().verify('app:y:v1', pkg)).toBe(false);
  });

  it.each([
    ['내용', () => writeFileSync(join(pkg, 'scripts', 'a.sh'), 'echo b')],
    ['파일 추가', () => writeFileSync(join(pkg, 'scripts', 'b.sh'), '')],
    ['파일 삭제', () => rmSync(join(pkg, 'manifest.json'))],
    ['빈 폴더 추가', () => mkdirSync(join(pkg, 'x'))],
    ['링크 추가', () => symlinkSync('/etc/hosts', join(pkg, 'l'))],
  ])('%s이(가) 바뀌면 맞지 않는다', (_n, change) => {
    open().seal('s', pkg);
    change();
    expect(open().verify('s', pkg)).toBe(false);
  });

  it('Finder가 만드는 .DS_Store는 봐준다', () => {
    open().seal('s', pkg);
    writeFileSync(join(pkg, '.DS_Store'), 'x');
    expect(open().verify('s', pkg)).toBe(true);
  });

  it('봉인 파일을 지우거나, 망가뜨리거나, 다른 키로 만들어 바꿔치기하면 모두 봉인 없음이 된다', () => {
    open().seal('s', pkg);
    const good = readFileSync(file());
    rmSync(file());
    expect(open().verify('s', pkg)).toBe(false);
    writeFileSync(file(), '{');
    expect(open().verify('s', pkg)).toBe(false);
    open('attacker').seal('s', pkg);
    expect(open().verify('s', pkg)).toBe(false);
    writeFileSync(file(), good);
    expect(open().verify('s', pkg)).toBe(true);
  });

  it('키를 감쌀 수 없으면 파일을 남기지 않고 이번 실행 동안만 유효하다', () => {
    const s = new Seals(file(), { ...crypto('x'), encrypt: () => { throw new Error('거절'); } });
    s.seal('s', pkg);
    expect(s.verify('s', pkg)).toBe(true);
    expect(open('x').verify('s', pkg)).toBe(false);
  });

  it('forget은 그 앱의 봉인만 버린다', () => {
    const s = open();
    s.seal('app:a:v1', pkg);
    s.seal('app:ab:v1', pkg);
    s.forget('app:a:');
    expect([s.verify('app:a:v1', pkg), open().verify('app:ab:v1', pkg)]).toEqual([false, true]);
  });

  it('이름과 내용의 경계를 섞어도 지문이 같아지지 않는다', () => {
    const other = join(tmp, 'o');
    mkdirSync(join(other, 'scripts'), { recursive: true });
    writeFileSync(join(other, 'manifest.json'), '{}echo a');
    writeFileSync(join(other, 'scripts', 'a.sh'), '');
    expect(digestPackage(other)).not.toBe(digestPackage(pkg));
  });
});
