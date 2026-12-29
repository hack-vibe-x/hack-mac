/**
 * 보호 폴더: 앱 패키지·봉인·설정·작업 폴더·복제한 CLI를 macOS가 지키는 곳(그룹 컨테이너)에 둔다.
 * macOS 15부터 다른 서명의 프로그램이 여기를 읽거나 바꾸려 하면 사용자에게 먼저 묻는다(2026-12-29 실측: 폴더 이름 바꾸기·읽기 모두 막힘,
 * HackMac과 그 자식 zsh는 묻지 않고 된다). 그래서 봉인을 확인한 직후나 앱을 만드는 도중에 파일을 바꿔치기할 수 없다.
 * macOS 14 이하와 개발 실행에서는 옛 자리(~/Library/Application Support/HackMac)를 그대로 쓴다.
 */
import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { claudeDir, moveClaudeProjects } from '../modules/account/isolate';
import { native } from './native';

/** build/entitlements.mac.plist와 같은 이름. 짧아야 한다: 이 아래 popup.sock의 경로가 104바이트를 넘으면 소켓을 못 만든다 */
const GROUP = '493CJL5C9A.hackmac';

/**
 * 서명한 빌드를 사용자의 데이터와 떨어뜨려 시험할 때만 있는 값: electron-builder -c.extraMetadata.hackmacProfile=test
 * 환경변수로 받지 않는다 — 켜는 쪽이 정할 수 있으면 자기가 만든 데이터를 HackMac에 물릴 수 있다. 앱 안의 package.json은 봉인돼 있다.
 */
export const profile = ((): string | null => {
  const p = (JSON.parse(readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8')) as { hackmacProfile?: unknown }).hackmacProfile;
  return typeof p === 'string' && /^[a-z0-9]{1,12}$/.test(p) ? p : null;
})();
const suffix = profile ? `-${profile}` : '';

let vault: string | null = null;
/** 열려 있으면 그 경로(= userData) */
export const vaultPath = (): string | null => vault;
/** 옮기다 생긴 일. 로그를 쓸 수 있게 된 뒤 main.ts가 적는다 */
export const vaultNotes: string[] = [];

/** 옛 자리를 쓰는 HackMac이 아직 돌고 있는가(Chromium의 단일 실행 표시: "<컴퓨터>-<pid>"를 가리키는 링크) */
const inUse = (dir: string): boolean => {
  try {
    process.kill(Number(readlinkSync(path.join(dir, 'SingletonLock')).split('-').at(-1)), 0);
    return true;
  } catch {
    return false;
  }
};

export function openVault(home: string): void {
  const old = app.getPath('userData') + suffix;
  if (profile) app.setPath('userData', old);
  try {
    const container = native.groupContainer(GROUP);
    if (!container) return;
    const dir = path.join(container, `data${suffix}`);
    if (Buffer.byteLength(path.join(dir, 'popup.sock')) > 103) return void vaultNotes.push('홈 경로가 길어 보호 폴더를 쓰지 않음');
    if (!existsSync(dir)) {
      if (inUse(old)) return void vaultNotes.push('옛 HackMac이 돌고 있어 이번에는 옮기지 않음');
      mkdirSync(container, { recursive: true });
      if (existsSync(old)) {
        renameSync(old, dir);
        vaultNotes.push(`데이터를 보호 폴더로 옮김: ${dir}`);
        try {
          const n = moveClaudeProjects(path.join(home, '.claude', 'projects'), path.join(claudeDir(path.join(dir, 'engine')), 'projects'), old, dir);
          if (n) vaultNotes.push(`Claude 대화 기록 ${n}개를 새 경로로 복사`);
        } catch (err) {
          vaultNotes.push(`Claude 대화 기록 복사 실패(대화는 새로 시작된다): ${String(err)}`);
        }
      } else mkdirSync(dir, { recursive: true });
    }
    app.setPath('userData', dir);
    vault = dir;
  } catch (err) {
    vaultNotes.push(`보호 폴더를 열지 못해 옛 자리를 씀: ${String(err)}`);
  }
}

/** 임시 파일(꾸러미 풀기·검증·평가)도 보호 폴더 안에. 단일 실행 잠금을 잡은 뒤에 부른다(Chromium이 같은 변수로 긴 소켓 경로를 만든다) */
export function useVaultTmp(): void {
  if (!vault) return;
  const tmp = path.join(vault, 'tmp');
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  process.env.TMPDIR = `${tmp}/`;
}
