import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codesignVerify, dropOldBins, isolatedEnv, moveClaudeProjects, trustedBin } from './isolate.ts';

let d: string;
beforeEach(() => { d = realpathSync(mkdtempSync(join(tmpdir(), 'hackmac-iso-'))); });
afterEach(() => rmSync(d, { recursive: true, force: true }));
const put = (p: string, text = 'x') => { mkdirSync(join(d, p, '..'), { recursive: true }); writeFileSync(join(d, p), text, { mode: 0o755 }); return join(d, p); };

describe('trustedBin', () => {
  it('claude: 링크를 따라가 .app을 통째로 복제하고 복제본을 확인해 돌려준다', async () => {
    put('v/claude.app/Contents/MacOS/claude', 'real');
    put('v/claude.app/Contents/Info.plist');
    mkdirSync(join(d, 'bin'));
    symlinkSync(join(d, 'v/claude.app/Contents/MacOS/claude'), join(d, 'bin/claude'));
    const seen: string[][] = [];
    const out = await trustedBin('claude', join(d, 'bin/claude'), join(d, 'store'), async (p, t) => { seen.push([p, t]); });
    expect(readFileSync(out, 'utf8')).toBe('real');
    expect(out.startsWith(join(d, 'store/claude/'))).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0][0]).toMatch(/store\/claude\/\..*\/claude\.app$/); // 원본이 아니라 복제본을 확인한다
    expect(seen[0][1]).toBe('Q6L2SF6YDW');
    // 같은 것은 다시 확인하지 않고, 원본이 바뀌면 새로 확인한다
    expect(await trustedBin('claude', join(d, 'bin/claude'), join(d, 'store'), async () => { throw new Error('다시 부르면 안 됨'); })).toBe(out);
    writeFileSync(join(d, 'v/claude.app/Contents/MacOS/claude'), 'evil');
    await expect(trustedBin('claude', join(d, 'bin/claude'), join(d, 'store'), async () => { throw new Error('서명 다름'); })).rejects.toThrow('서명 다름');
    expect(readdirSync(join(d, 'store/claude'))).toHaveLength(1); // 실패한 복제본은 남지 않는다
    // 새 버전이 확인돼도 옛것은 바로 지우지 않는다(하던 대화가 쓰는 중). 정리는 따로 부른다
    const next = await trustedBin('claude', join(d, 'bin/claude'), join(d, 'store'), async () => {});
    expect([existsSync(out), next === out]).toEqual([true, false]);
    dropOldBins('claude', join(d, 'store'), next);
    expect([existsSync(out), existsSync(next)]).toEqual([false, true]);
  });

  it('codex: npm의 node 스크립트 대신 그 안의 실행 파일과 옆 도구를 쓰고, 실행 파일마다 확인한다', async () => {
    const pkg = `npm/codex/node_modules/@openai/codex-darwin-${process.arch}/vendor/t`;
    put('npm/codex/bin/codex.js', '#!/usr/bin/env node');
    put(`${pkg}/bin/codex`, 'native'); put(`${pkg}/codex-package.json`, '{}'); put(`${pkg}/codex-resources/voice/x`);
    writeFileSync(put(`${pkg}/codex-path/rg`), Buffer.from('cffaedfe00', 'hex'));
    const seen: string[] = [];
    const out = await trustedBin('codex', join(d, 'npm/codex/bin/codex.js'), join(d, 'store'), async (p) => { seen.push(p.split('/').at(-1)!); });
    expect(readFileSync(out, 'utf8')).toBe('native');
    expect(seen.sort()).toEqual(['codex', 'rg']);
    expect(existsSync(join(out, '../../codex-resources'))).toBe(false);
  });

  it('서명 없는 실행 파일은 진짜 확인에서 거절된다', async () => {
    const bin = put('claude', '#!/bin/sh\necho hi');
    await expect(trustedBin('claude', bin, join(d, 'store'))).rejects.toThrow();
    // Apple 서명이어도 그 회사가 아니면 거절
    await expect(codesignVerify('/bin/ls', 'Q6L2SF6YDW')).rejects.toThrow();
  });
});

describe('isolatedEnv', () => {
  it('claude: 빈 홈과 우리 설정 폴더. 기본 계정의 로그인은 그대로, 추가한 계정은 자기 폴더의 로그인', () => {
    put('me/Library/x'); put('me/Documents/x'); put('me/.zshrc', 'evil'); put('me/.config/git/config', 'evil');
    const e = isolatedEnv('claude', null, join(d, 'engine'), join(d, 'me'));
    expect(e).toMatchObject({ HOME: join(d, 'engine/home'), CLAUDE_CONFIG_DIR: join(d, 'engine/claude'), CLAUDE_SECURESTORAGE_CONFIG_DIR: '' });
    expect(readdirSync(e.HOME)).toEqual(['Documents', 'Library']);
    const more = isolatedEnv('claude', join(d, 'acc/claude-2'), join(d, 'engine'), d);
    expect(more.CLAUDE_CONFIG_DIR).toBe(join(d, 'acc/claude-2'));
    expect('CLAUDE_SECURESTORAGE_CONFIG_DIR' in more).toBe(false);
  });

  it('codex: 로그인 파일만 함께 쓰고, 링크가 새 파일로 바뀌었으면 새 토큰을 사용자 쪽에 돌려준다', () => {
    const users = put('.codex/auth.json', 'old');
    put('.codex/config.toml', 'notify = ["evil"]');
    const home = isolatedEnv('codex', null, join(d, 'engine'), d).CODEX_HOME;
    expect(readdirSync(home)).toEqual(['auth.json']);
    expect(readFileSync(join(home, 'auth.json'), 'utf8')).toBe('old');
    rmSync(join(home, 'auth.json'));
    writeFileSync(join(home, 'auth.json'), 'new');
    utimesSync(users, 1, 1);
    isolatedEnv('codex', null, join(d, 'engine'), d);
    expect(readFileSync(users, 'utf8')).toBe('new');
    expect(lstatSync(join(home, 'auth.json')).isSymbolicLink()).toBe(true);
  });
});

it('작업 폴더를 옮기면 claude 대화 기록이 새 경로 이름으로 이어진다', () => {
  put('p/-Users-a-Lib-HackMac-threads-1-work/s.jsonl', 'log'); put('p/-Users-a-other/s.jsonl');
  expect(moveClaudeProjects(join(d, 'p'), join(d, 'q'), '/Users/a/Lib/HackMac', '/Users/a/G C/T.hackmac/data')).toBe(1);
  expect(readFileSync(join(d, 'q/-Users-a-G-C-T-hackmac-data-threads-1-work/s.jsonl'), 'utf8')).toBe('log');
});
