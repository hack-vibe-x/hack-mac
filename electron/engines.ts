/**
 * claude·codex를 어디서 찾아 어떤 환경으로 돌리나. 보호 폴더가 열려 있으면(vault.ts) 서명을 확인한 복제본을
 * 격리된 홈·설정으로 돌리고(modules/account/isolate.ts), 아니면 사용자가 깔아 둔 것을 그대로 돌린다.
 *
 * HACKMAC_CLI_DIRS(콜론 구분)가 있으면 그 폴더에서만 CLI를 찾는다 — E2E가 가짜 CLI를 쓰게 하려는 것.
 */
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configDirOf, type Account } from '../modules/account/accounts';
import { accountEnv, resolveBin, searchDirs, type Vendor } from '../modules/account/cli';
import { claudeDir, codexDir, dropOldBins, engineHome, isolatedEnv, trustedBin } from '../modules/account/isolate';
import { copySession, hasSession } from '../modules/account/session';
import { appLog, describeError } from './log';
import { vaultPath } from './vault';

const root = (): string | null => { const v = vaultPath(); return v && path.join(v, 'engine'); };

/** HackMac이 CLI를 새로 깔 홈. 보호 폴더 안이라 까는 도중에도 바꿔치기할 수 없다 */
export const installHome = (): string => { const r = root(); return r ? engineHome(r) : os.homedir(); };

export const cliDirs = (): string[] =>
  process.env.HACKMAC_CLI_DIRS ? process.env.HACKMAC_CLI_DIRS.split(path.delimiter).filter(Boolean) : [...searchDirs(), ...(root() ? [path.join(installHome(), '.local', 'bin')] : [])];

/** 확인에 실패한 것(경로+수정 시각). 상태를 볼 때마다 다시 확인하지 않게 */
const refused = new Set<string>();
/** 확인이 끝나 바로 쓸 수 있는 복제본 */
const ready = new Map<Vendor, string>();
const checking = new Map<Vendor, Promise<void>>();

const check = async (v: Vendor, r: string): Promise<void> => {
  const store = path.join(r, 'cli');
  for (const d of cliDirs()) {
    const bin = resolveBin(v, [d]);
    if (!bin) continue;
    const key = `${bin}|${statSync(bin).mtimeMs}`;
    if (refused.has(key)) continue;
    try {
      const out = await trustedBin(v, bin, store);
      const first = !ready.has(v);
      ready.set(v, out);
      if (first) dropOldBins(v, store, out);
      return;
    } catch (err) {
      refused.add(key);
      appLog.warn('studio', `${bin}: 만든 회사의 서명을 확인하지 못해 쓰지 않음 — ${describeError(err)}`);
    }
  }
  ready.delete(v);
};

/** CLI를 찾아 확인한다. 새로 깔렸거나 업데이트됐으면 몇 초 걸리고, 아니면 바로 끝난다. HackMac은 그동안 멈추지 않는다 */
export const findBin = async (v: Vendor): Promise<string | null> => {
  const r = root();
  if (r) {
    if (!checking.has(v)) checking.set(v, check(v, r).catch((err) => appLog.warn('studio', `${v} 확인 실패: ${describeError(err)}`)).finally(() => checking.delete(v)));
    await checking.get(v);
  }
  return binNow(v);
};
const binNow = (v: Vendor): string | null => (root() ? ready.get(v) ?? null : resolveBin(v, cliDirs()));

/** 지금 바로 쓸 CLI. 그새 업데이트됐으면 뒤에서 확인하고, 끝날 때까지는 확인해 둔 것을 쓴다 */
export const binFor = (v: Vendor): string | null => {
  void findBin(v);
  return binNow(v);
};

/** 그 계정으로 CLI를 부를 때 더할 환경변수 */
export const envOf = (a: Account): Record<string, string> => {
  const r = root();
  return r ? isolatedEnv(a.vendor, a.configDir, r, os.homedir()) : accountEnv(a.vendor, a.configDir);
};

/** 그 계정의 대화 기록이 있는 폴더 */
export const sessionDirOf = (a: Account): string => {
  const r = root();
  return r && a.configDir === null ? (a.vendor === 'claude' ? claudeDir(r) : codexDir(r)) : configDirOf(a);
};

/** 격리하기 전에 만든 대화는 사용자의 설정 폴더에 있다. 이어 열 수 있게 가져온다(Claude 것은 작업 경로도 바뀌어 vault.ts가 옮긴다) */
export const bringSession = (a: Account, session: string): void => {
  if (!root() || a.configDir !== null) return;
  const to = sessionDirOf(a);
  const from = configDirOf(a);
  if (hasSession(a.vendor, to, session) || !hasSession(a.vendor, from, session)) return;
  const r = copySession(a.vendor, from, to, session);
  appLog.info('studio', `옛 대화 가져오기(${a.vendor}): ${r.ok ? r.copied.join(', ') : r.detail}`);
};
