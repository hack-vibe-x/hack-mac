/**
 * claude·codex를 HackMac의 자식으로 돌릴 때, 이 Mac의 다른 프로그램이 끼워 넣은 코드가 함께 돌지 않게 한다.
 * HackMac의 자식은 HackMac이 받은 macOS 권한을 나눠 쓰기 때문이다. 보호 폴더(electron/harden.ts)가 있을 때만 쓴다.
 *
 *   실행 파일  보호 폴더로 복제한 뒤, 복제본이 그 회사 서명인지 확인하고 복제본을 돌린다. 원본이 그 뒤에 바뀌어도 상관없다
 *   홈         숨김 파일이 없는 홈을 준다. ~/.zshrc 등은 ZDOTDIR로도 막히지 않았다(claude가 직접 읽는다, 2.1.357 실측)
 *   설정       사용자 설정 폴더(~/.claude, ~/.codex)를 쓰지 않는다. 훅·MCP·플러그인·셸 스냅숏이 거기 있다. 로그인은 그대로 이어진다
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import type { Vendor } from './cli.ts';

// 수백 MB의 서명을 확인하는 데 몇 초가 걸린다. 그동안 단축키·팝업이 멈추지 않게 기다리지 않는 방식만 쓴다
const exec = promisify(execFile);

const TEAM: Record<Vendor, string> = { claude: 'Q6L2SF6YDW', codex: '2DC432GLL2' };

/** 서명 확인. 복제본의 모든 바이트가 서명과 맞고, 서명한 쪽이 그 회사여야 한다 */
export type Verify = (path: string, team: string) => Promise<void>;
export const codesignVerify: Verify = async (path, team) => {
  await exec('/usr/bin/codesign', ['--verify', '--strict', '--deep', `-R=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[subject.OU] = "${team}"`, path], { timeout: 60_000 });
};

/** npm으로 깐 codex는 node 스크립트다. 그 안에 든 진짜 실행 파일을 찾는다. 못 찾으면 그대로(서명 확인에서 걸린다) */
const nativeOf = (vendor: Vendor, real: string): string => {
  if (vendor !== 'codex' || basename(real) === 'codex') return real;
  const pkg = `codex-darwin-${process.arch}`;
  for (const root of [join(dirname(real), '../node_modules/@openai', pkg), join(dirname(real), '../..', pkg)]) {
    const vendorDir = join(root, 'vendor');
    if (!existsSync(vendorDir)) continue;
    for (const d of readdirSync(vendorDir)) if (existsSync(join(vendorDir, d, 'bin/codex'))) return join(vendorDir, d, 'bin/codex');
  }
  return real;
};

/** 함께 복제할 덩어리의 뿌리와, 그중 가져올 것. claude는 .app, codex는 옆 도구(rg 등)가 든 폴더 */
const unitOf = (bin: string): { root: string; parts: string[] | null } => {
  const app = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(bin);
  if (app) return { root: app[1], parts: null };
  const up = dirname(dirname(bin));
  if (basename(dirname(bin)) === 'bin' && existsSync(join(up, 'codex-package.json'))) return { root: up, parts: ['bin', 'codex-path', 'codex-package.json'] };
  return { root: dirname(bin), parts: [basename(bin)] };
};

const filesIn = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return filesIn(p);
    if (d.isFile()) return [p];
    throw new Error(`링크나 특수 파일은 둘 수 없음: ${p}`);
  });
const isMachO = (file: string): boolean => {
  const fd = openSync(file, 'r');
  try {
    const b = Buffer.alloc(4);
    return readSync(fd, b, 0, 4, 0) === 4 && ['cffaedfe', 'cafebabe', 'cafebabf'].includes(b.toString('hex'));
  } finally {
    closeSync(fd);
  }
};

/**
 * 믿을 수 있는 복제본의 실행 파일 경로. 그 회사 서명이 아니면 던진다.
 * 이미 복제해 둔 것이면 다시 확인하지 않는다(보호 폴더 안이라 바뀔 수 없다). CLI가 업데이트되면 새로 복제한다.
 */
export const trustedBin = async (vendor: Vendor, bin: string, store: string, verify: Verify = codesignVerify): Promise<string> => {
  const real = nativeOf(vendor, realpathSync(bin));
  const { root, parts } = unitOf(real);
  const st = statSync(real);
  const dir = join(store, vendor);
  const key = createHash('sha256').update(JSON.stringify([real, st.ino, st.size, st.mtimeMs])).digest('hex').slice(0, 16);
  const dest = join(dir, key);
  const inside = join(dest, basename(root), relative(root, real));
  if (existsSync(inside)) return inside;

  const tmp = join(dir, `.${key}.${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(join(tmp, basename(root)), { recursive: true });
  try {
    // -c: APFS 복제. 250MB도 바로 끝나고 자리를 더 쓰지 않는다
    if (parts) for (const p of parts) { if (existsSync(join(root, p))) await exec('/bin/cp', ['-Rc', join(root, p), join(tmp, basename(root), p)]); }
    else await exec('/bin/cp', ['-Rc', `${root}/`, join(tmp, basename(root))]);
    const files = filesIn(tmp);
    if (parts) await Promise.all(files.filter((f) => isMachO(f) || f === join(tmp, basename(root), relative(root, real))).map((f) => verify(f, TEAM[vendor])));
    else await verify(join(tmp, basename(root)), TEAM[vendor]);
    rmSync(dest, { recursive: true, force: true });
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return inside;
};

/** 옛 버전 정리. 하던 대화가 옆 도구(rg 등)를 그 자리에서 다시 부르므로, 엔진이 하나도 안 돌 때(뜬 직후)만 부른다 */
export const dropOldBins = (vendor: Vendor, store: string, keep: string): void => {
  const dir = join(store, vendor);
  for (const d of readdirSync(dir)) if (!keep.startsWith(join(dir, d) + '/')) rmSync(join(dir, d), { recursive: true, force: true });
};

/** 엔진에 줄 홈과 설정 폴더를 만들고, 그 환경변수를 돌려준다. configDir: 추가한 계정의 설정 폴더(기본 계정이면 null) */
export const isolatedEnv = (vendor: Vendor, configDir: string | null, root: string, home: string): Record<string, string> => {
  const h = engineHome(root);
  mkdirSync(h, { recursive: true, mode: 0o700 });
  // 문서·다운로드 같은 폴더와 Library(키체인의 로그인 정보)는 진짜 홈의 것을 본다. 셸과 도구가 저절로 읽어 실행하는 것은 숨김 파일이다
  for (const d of readdirSync(home, { withFileTypes: true })) if (d.isDirectory() && !d.name.startsWith('.')) link(join(home, d.name), join(h, d.name));
  // GIT_CEILING: git은 위 폴더로 올라가며 .git을 찾고, 거기 적힌 명령(core.fsmonitor)을 돌린다. 보호 폴더 밖까지 올라가지 않게 한다
  const base = { HOME: h, ZDOTDIR: '/var/empty', GIT_CEILING_DIRECTORIES: dirname(dirname(root)), DISABLE_AUTOUPDATER: '1' };
  if (vendor === 'claude') {
    const dir = configDir ?? claudeDir(root);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // SECURESTORAGE를 비우면 설정 폴더를 옮겨도 기본 계정의 로그인을 그대로 쓴다
    return { ...base, CLAUDE_CONFIG_DIR: dir, ...(configDir ? {} : { CLAUDE_SECURESTORAGE_CONFIG_DIR: '' }), CLAUDE_CODE_SAFE_MODE: '1' };
  }
  const dir = configDir ?? codexDir(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!configDir) shareAuth(join(home, '.codex', 'auth.json'), join(dir, 'auth.json'));
  return { ...base, CODEX_HOME: dir };
};
export const engineHome = (root: string): string => join(root, 'home');
export const claudeDir = (root: string): string => join(root, 'claude');
export const codexDir = (root: string): string => join(root, 'codex');

const link = (to: string, at: string): void => {
  try { if (lstatSync(at).isSymbolicLink()) return; } catch { /* 없음 */ }
  symlinkSync(to, at);
};

/** 로그인 정보(auth.json) 하나만 사용자의 것과 함께 쓴다. 토큰이 갱신되면 양쪽이 같은 파일을 봐야 한쪽이 로그아웃되지 않는다 */
const shareAuth = (users: string, ours: string): void => {
  let st: ReturnType<typeof lstatSync> | null = null;
  try { st = lstatSync(ours); } catch { /* 없음 */ }
  if (st?.isSymbolicLink()) return;
  if (st) {
    // codex가 링크를 새 파일로 바꿔치운 경우: 새 것을 사용자 쪽으로 돌려주고 다시 잇는다
    if (!existsSync(users) || statSync(users).mtimeMs < st.mtimeMs) {
      mkdirSync(dirname(users), { recursive: true, mode: 0o700 });
      copyFileSync(ours, users);
    }
    rmSync(ours);
  }
  symlinkSync(users, ours);
};

/** 작업 폴더가 옮겨지면 claude가 이어 열 대화를 못 찾는다(폴더 이름이 작업 경로에서 나온다). 새 이름으로 복사한다 */
export const claudeProjectName = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');
export const moveClaudeProjects = (fromProjects: string, toProjects: string, oldRoot: string, newRoot: string): number => {
  if (!existsSync(fromProjects)) return 0;
  const prefix = claudeProjectName(oldRoot);
  let n = 0;
  for (const d of readdirSync(fromProjects)) {
    if (!d.startsWith(prefix)) continue;
    mkdirSync(toProjects, { recursive: true });
    execFileSync('/bin/cp', ['-Rc', join(fromProjects, d), join(toProjects, claudeProjectName(newRoot) + d.slice(prefix.length))]);
    n++;
  }
  return n;
};
