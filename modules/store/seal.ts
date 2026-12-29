/**
 * 봉인: HackMac이 설치한 패키지의 지문을 HackMac만 쥔 키로 적어 두고, 실행 직전에 다시 맞춰 본다.
 * 이 Mac의 다른 프로그램이 앱 폴더에 앱을 넣거나 스크립트를 바꾸면, 그 스크립트는 HackMac의 자식으로 돌아
 * HackMac이 받은 macOS 권한(자동화 등)을 나눠 쓰게 된다. 봉인이 없거나 맞지 않으면 사용자가 확인할 때까지 돌리지 않는다.
 *
 * 키는 주입받은 암호화(Electron safeStorage — 키체인이 HackMac 서명에 묶어 쥔다)로 감싸 파일에 둔다. 다른 프로그램은
 * 파일을 지우거나 망가뜨릴 수는 있어도 맞는 봉인을 만들지 못한다. 그래서 파일을 못 읽는 것은 "모두 봉인 없음"이지 "새로 봉인"이 아니다.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SecretCrypto } from '../secrets/secrets.ts';

/** 폴더 내용 전체의 지문. 링크가 있으면 던진다(가리키는 곳은 봉인할 수 없다) */
export const digestPackage = (dir: string): string => {
  const h = createHash('sha256');
  const walk = (rel: string): void => {
    for (const d of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(rel, d.name);
      if (d.isDirectory()) {
        h.update(`${JSON.stringify(['dir', p])}\n`);
        walk(p);
      } else if (d.isFile()) {
        if (d.name === '.DS_Store') continue; // 사용자가 Finder로 폴더를 열기만 해도 생긴다
        h.update(`${JSON.stringify(['file', p, createHash('sha256').update(readFileSync(join(dir, p))).digest('hex')])}\n`);
      } else throw new Error(`${p}: 링크나 특수 파일은 둘 수 없음`);
    }
  };
  walk('');
  return h.digest('hex');
};

const KEY_RE = /^[0-9a-f]{64}$/;

export class Seals {
  private key: Buffer | null = null;
  private items: Record<string, string> = {};

  constructor(private readonly path: string, private readonly crypto: SecretCrypto) {}

  /** 처음 쓸 때 연다. 못 열면 이번 실행 동안만 쓰는 새 키로 시작한다(옛 봉인은 모두 맞지 않게 된다) */
  private open(): Buffer {
    if (this.key) return this.key;
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as { key?: unknown; items?: unknown };
      const hex = this.crypto.decrypt(Buffer.from(String(raw.key), 'base64'));
      if (!KEY_RE.test(hex) || typeof raw.items !== 'object' || raw.items === null) throw new Error('봉인 파일이 깨짐');
      this.items = Object.fromEntries(Object.entries(raw.items).filter((e): e is [string, string] => typeof e[1] === 'string'));
      this.key = Buffer.from(hex, 'hex');
    } catch {
      this.items = {};
      this.key = randomBytes(32);
    }
    return this.key;
  }

  private mac(subject: string, dir: string): Buffer {
    return createHmac('sha256', this.open()).update(JSON.stringify([subject, digestPackage(dir)])).digest();
  }

  /** subject: 무엇으로 봉인했나(앱 id·버전 등). 다른 앱의 자리로 옮기면 맞지 않는다 */
  seal(subject: string, dir: string): void {
    const mac = this.mac(subject, dir).toString('hex'); // 먼저 계산한다: 처음이면 open()이 items를 바꿔 끼운다
    this.items[subject] = mac;
    this.flush();
  }

  verify(subject: string, dir: string): boolean {
    this.open();
    const want = this.items[subject];
    if (want === undefined || !KEY_RE.test(want)) return false;
    try {
      return timingSafeEqual(Buffer.from(want, 'hex'), this.mac(subject, dir));
    } catch {
      return false; // 못 읽는 파일·링크
    }
  }

  /** 그 앞머리로 시작하는 봉인을 버린다 */
  forget(prefix: string): void {
    this.open();
    const keep = Object.entries(this.items).filter(([k]) => !k.startsWith(prefix));
    if (keep.length === Object.keys(this.items).length) return;
    this.items = Object.fromEntries(keep);
    this.flush();
  }

  private flush(): void {
    // 키를 감쌀 수 없으면 남기지 않는다. 이번 실행 동안만 유효하고 다음에 다시 묻는다
    let key: string;
    try {
      if (!this.crypto.available()) return;
      key = this.crypto.encrypt(this.open().toString('hex')).toString('base64');
    } catch {
      return; // 사용자가 키체인 접근을 거절함 등
    }
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ schema: 1, key, items: this.items }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}
