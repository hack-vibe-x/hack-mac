/**
 * 배포본이 뜨자마자(다른 모듈보다 먼저) 하는 일. electron/main.ts의 첫 import여야 한다.
 * HackMac을 켜는 쪽이 환경변수나 실행 인자로 코드를 끼워 넣지 못하게 한다 — 끼어든 코드는 HackMac의 macOS 권한을 나눠 쓴다.
 * 그리고 데이터를 보호 폴더로 옮긴다(electron/vault.ts).
 * (Electron을 Node로 돌리는 길은 build/after-pack.cjs가 막고, 앱 폴더 바꿔치기는 modules/store/seal.ts가 막는다)
 */
import { app } from 'electron';
import os from 'node:os';
import { openVault } from './vault';

/** launchd가 주는 역할(build/launchd/)과 Finder가 붙이는 것만 안다. 나머지는 Chromium 스위치다:
 *  --remote-debugging-port(화면을 밖에서 조종), --use-mock-keychain(봉인·비밀값의 키를 누구나 아는 값으로 바꿈) 등 */
const KNOWN_ARG = /^(--role=(resident|studio)|-psn_\d+_\d+)$/;
/** 스크립트와 CLI가 받아도 되는 것만 남긴다(ZDOTDIR·PERL5OPT·HACKMAC_CLI_DIRS 같은 것이 따라 들어오지 않게) */
const KEEP_ENV = /^(USER|LOGNAME|TMPDIR|LANG|LC_[A-Z]+|TZ|SSH_AUTH_SOCK|__CF_USER_TEXT_ENCODING|XPC_[A-Z_]+|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy)$/;

if (app.isPackaged) {
  const unknown = process.argv.slice(1).filter((a) => !KNOWN_ARG.test(a));
  if (unknown.length) {
    console.error(`HackMac: 모르는 실행 인자라 켜지 않아요: ${unknown.join(' ')}`);
    process.exit(1);
  }
  for (const k of Object.keys(process.env)) if (!KEEP_ENV.test(k)) delete process.env[k];
  // Finder·launchd로 떴을 때와 같게 맞춘다. claude·codex는 modules/account/cli.ts가 알려진 자리에서 찾는다
  const me = os.userInfo();
  Object.assign(process.env, { HOME: me.homedir, SHELL: me.shell ?? '/bin/zsh', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' });
  openVault(me.homedir);
}
