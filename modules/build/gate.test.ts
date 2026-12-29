import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatReport, runGate, type GateOptions } from './gate.ts';

const STUB = join(process.cwd(), 'resources', 'bin', 'hackmac-popup-stub');
let tmp: string;
let pkg: string;

const manifest = (over: Record<string, unknown> = {}) => ({
  schema: 1, id: 'my.greet', version: '1', author: { name: 'me', signature: null }, hackmac: { min: '2.0.0' },
  name: '인사', icon: '👋', tagline: '{hotkey:hi} 누르면 인사', usage: ['{hotkey:hi}를 누른다'],
  triggers: [{ kind: 'hotkey', script: 'scripts/hi.sh', key: 'hi', name: '인사하기', description: '이름을 묻고 인사를 남긴다' }],
  capabilities: { popup: '>=1' }, permissions: { network: [], automation: [], accessibility: false, fullDiskAccess: false },
  settings: [{ key: 'greeting', label: '인사말', type: 'string', default: '안녕' }], secrets: [], references: [], ...over,
});

const write = (rel: string, body: string) => {
  const p = join(pkg, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, body);
};

/** 잘 만든 앱: 팝업으로 이름을 받아 데이터 폴더에 인사를 남긴다. 시험은 가짜 팝업으로 그 결과를 본다 */
const goodApp = () => {
  write('manifest.json', JSON.stringify(manifest()));
  write('scripts/hi.sh', '#!/bin/zsh\nname=$("$HACKMAC_POPUP" prompt --title 인사 --prompt 이름 --ok 확인 --cancel 취소 --default 친구) || exit 0\necho "판단: 이름=$name"\nprint -r -- "$HACKMAC_SETTING_GREETING, $name" > "$HACKMAC_DATA_DIR/last.txt"\n');
  write('checks/R1-greets.sh', '#!/bin/zsh\nset -e\nHACKMAC_STUB_PROMPT=지호 zsh "$HACKMAC_APP_DIR/scripts/hi.sh"\n[[ "$(cat "$HACKMAC_DATA_DIR/last.txt")" == "안녕, 지호" ]]\n');
  write('checks/R2-cancel.sh', '#!/bin/zsh\nHACKMAC_STUB_CANCEL=1 zsh "$HACKMAC_APP_DIR/scripts/hi.sh" || exit 1\n[[ ! -e "$HACKMAC_DATA_DIR/last.txt" ]]\n');
};

const opts = (over: Partial<GateOptions> = {}): GateOptions => ({
  capabilities: { popup: 1 }, realHome: homedir(), popupStub: STUB,
  requirements: [{ id: 'R1', manual: false }, { id: 'R2', manual: false }], ...over,
});
const failed = (r: Awaited<ReturnType<typeof runGate>>) => r.checks.filter((c) => !c.ok).map((c) => c.id);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hackmac-gatet-'));
  pkg = join(tmp, 'app');
  mkdirSync(pkg);
  chmodSync(STUB, 0o755);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('runGate', () => {
  it('잘 만든 앱은 통과하고, 요구사항마다 시험 결과가 붙는다', async () => {
    goodApp();
    const r = await runGate(pkg, opts());
    expect(failed(r), formatReport(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.requirements).toEqual({ R1: 'passed', R2: 'passed' });
    expect(r.runs.map((x) => [x.file, x.requirement, x.ok])).toEqual([['checks/R1-greets.sh', 'R1', true], ['checks/R2-cancel.sh', 'R2', true]]);
    expect(r.runs[0].output).toContain('hackmac-popup-stub: prompt');
  });

  it('선언이 없거나 깨졌으면 package에서 걸린다', async () => {
    expect(failed(await runGate(pkg, opts()))).toEqual(['package']);
    goodApp();
    write('manifest.json', JSON.stringify(manifest({ tagline: 'Alt+1 누르면' })));
    expect(failed(await runGate(pkg, opts()))).toContain('package');
  });

  it('없는 능력을 요구하면 capabilities', async () => {
    goodApp();
    write('manifest.json', JSON.stringify(manifest({ capabilities: { popup: '>=1', ocr: '>=1' } })));
    const r = await runGate(pkg, opts());
    expect(failed(r)).toEqual(['capabilities']);
    expect(r.checks.find((c) => c.id === 'capabilities')!.problems[0]).toContain("'ocr'");
  });

  it('내 홈 절대경로·외부 도구·sudo는 portability', async () => {
    goodApp();
    write('scripts/extra.sh', `#!/bin/zsh\n# 주석의 brew install은 괜찮다\ncat ${homedir()}/notes.txt\nbrew install jq\nx=$(python3 -c 1)\nsudo rm -rf /tmp/x\ncat /Users/someone/a\nls /Users/Shared\necho "판단: 끝"\n`);
    const r = await runGate(pkg, opts());
    expect(failed(r)).toEqual(['portability']);
    const p = r.checks.find((c) => c.id === 'portability')!.problems.join('\n');
    expect(p).toContain('홈 경로');
    expect(p).toContain("'brew'");
    expect(p).toContain("'python3'");
    expect(p).toContain('sudo');
    expect(p).toContain('extra.sh:7: 사용자 절대경로');
    expect(p).not.toContain(':2:');
    expect(p).not.toContain(':8:');
  });

  it('선언 안 한 자동화·주소는 declared, 와일드카드는 허용', async () => {
    goodApp();
    write('manifest.json', JSON.stringify(manifest({ permissions: { network: ['*.example.com'], automation: ['Calendar'], accessibility: false, fullDiskAccess: false } })));
    write('scripts/x.sh', '#!/bin/zsh\nosascript -e \'tell application "Calendar" to get name\'\nosascript -e \'tell application "Reminders" to get name\'\ncurl -s https://api.example.com/q\ncurl -s https://evil.test/q\necho "판단: 끝"\n');
    write('checks/E1-offline.sh', '#!/bin/zsh\nexit 0\n');
    const r = await runGate(pkg, opts());
    expect(failed(r)).toEqual(['declared']);
    expect(r.checks.find((c) => c.id === 'declared')!.problems).toEqual(['scripts/x.sh:3: "Reminders" 자동화를 permissions.automation에 적지 않음', 'scripts/x.sh:5: evil.test 접속을 permissions.network에 적지 않음']);
  });

  it('osascript 다이얼로그는 popup, 시험에서 osascript는 portability', async () => {
    goodApp();
    write('scripts/d.sh', '#!/bin/zsh\nosascript -e \'display dialog "hi"\'\nosascript -e \'display notification "ok"\'\n');
    write('checks/R1-x.sh', '#!/bin/zsh\nosascript -e \'return 1\'\n');
    const r = await runGate(pkg, opts());
    expect(failed(r)).toEqual(expect.arrayContaining(['popup', 'portability']));
    expect(r.checks.find((c) => c.id === 'popup')!.problems).toEqual(['scripts/d.sh:2: osascript 다이얼로그 대신 "$HACKMAC_POPUP" select|prompt|confirm|date를 쓴다']);
  });

  it('문법 오류는 syntax', async () => {
    goodApp();
    write('scripts/bad.sh', '#!/bin/zsh\nif [[ 1 ]]; then\necho x\n');
    expect(failed(await runGate(pkg, opts()))).toEqual(['syntax']);
  });

  it('설치된 버전보다 크지 않으면 version', async () => {
    goodApp();
    expect(failed(await runGate(pkg, opts({ installedVersion: '1' })))).toEqual(['version']);
    expect(failed(await runGate(pkg, opts({ installedVersion: '0' })))).toEqual([]);
  });

  it('시험 실패·시험 없는 요구사항은 checks, manual은 시험 없이 넘어간다', async () => {
    goodApp();
    write('checks/R2-cancel.sh', '#!/bin/zsh\necho 왜 실패하는지 >&2\nexit 3\n');
    const r = await runGate(pkg, opts({ requirements: [{ id: 'R1', manual: false }, { id: 'R2', manual: false }, { id: 'R3', manual: false }, { id: 'R4', manual: true }] }));
    expect(failed(r)).toEqual(['checks']);
    expect(r.requirements).toEqual({ R1: 'passed', R2: 'failed', R3: 'missing', R4: 'manual' });
    const p = r.checks.find((c) => c.id === 'checks')!.problems.join('\n');
    expect(p).toContain('왜 실패하는지');
    expect(p).toContain('R3: 시험이 없음');
  });

  it('시험은 기본 PATH와 빈 가짜 홈에서 돈다(내 맥의 도구·파일에 기대면 실패)', async () => {
    goodApp();
    write('checks/R1-env.sh', `#!/bin/zsh\n[[ "$PATH" == "/usr/bin:/bin:/usr/sbin:/sbin" ]] || exit 1\n[[ "$HOME" != "${homedir()}" ]] || exit 2\n[[ -z "$(ls -A "$HOME")" ]] || exit 3\n[[ "$HACKMAC_CHECK" == 1 ]] || exit 4\n`);
    const r = await runGate(pkg, opts({ realHome: '/nonexistent-home' }));
    expect(r.runs.find((x) => x.file === 'checks/R1-env.sh')).toMatchObject({ ok: true });
  });

  it('요구사항이 전부 manual이어도 시험 파일이 하나도 없으면 막는다', async () => {
    goodApp();
    rmSync(join(pkg, 'checks'), { recursive: true });
    const r = await runGate(pkg, opts({ requirements: [{ id: 'R1', manual: true }] }));
    expect(failed(r)).toEqual(['checks']);
    expect(r.checks.find((c) => c.id === 'checks')!.problems[0]).toContain('하나도 없음');
  });

  it('멈춘 시험은 시간 초과로 끊는다', async () => {
    goodApp();
    write('checks/R1-hang.sh', '#!/bin/zsh\nsleep 30\n');
    const r = await runGate(pkg, opts({ checkTimeoutMs: 500 }));
    expect(r.runs.find((x) => x.file === 'checks/R1-hang.sh')).toMatchObject({ ok: false, output: expect.stringContaining('시간 초과') });
  });

  it('심볼릭 링크는 files', async () => {
    goodApp();
    symlinkSync('/etc/hosts', join(pkg, 'scripts', 'link'));
    expect(failed(await runGate(pkg, opts()))).toEqual(['files']);
  });
  describe('서비스 기준(baseline)', () => {
    const baselineOf = async () => (await runGate(pkg, opts())).checks.find((c) => c.id === 'baseline')!;

    it('잘 만든 앱은 통과', async () => {
      goodApp();
      expect((await baselineOf()).ok).toBe(true);
    });

    it('S2: 선언만 하고 안 읽는 설정, 읽는데 선언 안 한 설정을 잡는다', async () => {
      goodApp();
      write('manifest.json', JSON.stringify(manifest({ settings: [{ key: 'greeting', label: '인사말', type: 'string', default: '안녕' }, { key: 'unused', label: '안 쓰는 값', type: 'number', default: 1 }] })));
      write('scripts/more.sh', '#!/bin/zsh\necho "판단: $HACKMAC_SETTING_SECRET_HOUR"\n');
      const b = await baselineOf();
      expect(b.ok).toBe(false);
      expect(b.problems.join('\n')).toContain("설정 'unused'(안 쓰는 값)을 읽는 스크립트가 없음");
      expect(b.problems.join('\n')).toContain('$HACKMAC_SETTING_SECRET_HOUR를 읽지만 settings에 선언이 없음');
    });

    it('S2: 스케줄이 시각 설정을 가리키면 스크립트가 직접 안 읽어도 쓰는 것이다', async () => {
      goodApp();
      write('manifest.json', JSON.stringify(manifest({
        settings: [{ key: 'greeting', label: '인사말', type: 'string', default: '안녕' }, { key: 'at', label: '알림 시각', type: 'time', default: '09:00' }],
        triggers: [{ kind: 'hotkey', script: 'scripts/hi.sh', key: 'hi', name: '인사하기', description: 'd' }, { kind: 'schedule', script: 'scripts/hi.sh', name: '매일', atSetting: 'at' }],
      })));
      expect((await baselineOf()).ok).toBe(true);
    });

    it('S5: 외부 접속·자동화가 있으면 실패 경로 시험(checks/E*)이 있어야 한다', async () => {
      goodApp();
      write('manifest.json', JSON.stringify(manifest({ permissions: { network: ['api.example.com'], automation: [], accessibility: false, fullDiskAccess: false } })));
      write('scripts/net.sh', '#!/bin/zsh\ncurl -s https://api.example.com/q || echo "판단: 접속 실패"\n');
      expect((await baselineOf()).problems.join('\n')).toContain('S5');
      write('checks/E1-offline.sh', '#!/bin/zsh\nexit 0\n');
      expect((await baselineOf()).ok).toBe(true);
    });

    it('S7: 기록 줄(echo·log)이 없는 스크립트를 잡는다. 주석의 echo는 세지 않는다', async () => {
      goodApp();
      write('scripts/quiet.sh', '#!/bin/zsh\n# echo 이건 주석\ndate > /dev/null\n');
      expect((await baselineOf()).problems).toEqual(['S7: scripts/quiet.sh에 기록 줄이 없음 → 판단 지점마다 echo(AppleScript는 log)로 남긴다']);
      write('scripts/quiet.sh', '#!/bin/zsh\nosascript - <<EOF\nlog "판단: 시작"\nEOF\n');
      expect((await baselineOf()).ok).toBe(true);
    });
  });

  describe('메뉴바', () => {
    const trayApp = (over: Record<string, unknown> = {}) => {
      write('manifest.json', JSON.stringify(manifest({
        capabilities: { tray: '>=1' }, settings: [], tagline: '메뉴바에서 본다', usage: ['아이콘을 누른다'],
        triggers: [{ kind: 'schedule', script: 'scripts/show.sh', name: '갱신', every: 60 }, { kind: 'action', script: 'scripts/act.sh', name: '메뉴' }], ...over,
      })));
      write('scripts/show.sh', '#!/bin/zsh\necho "판단: 3개"\n"$HACKMAC_TRAY" set --title "3" --submenu "서버" --item stop-1 "종료" --end\n');
      write('scripts/act.sh', '#!/bin/zsh\necho "판단: $HACKMAC_ACTION"\n"$HACKMAC_TRAY" clear\n');
      write('checks/R1-show.sh', '#!/bin/zsh\nzsh "$HACKMAC_APP_DIR/scripts/show.sh" || exit 1\n[[ "$(cat "$HACKMAC_DATA_DIR/tray-stub.txt")" == $\'title=3\\nsubmenu 서버\\nitem stop-1 종료\\nend\' ]]\n');
    };
    const o = () => opts({ capabilities: { popup: 1, tray: 1 }, requirements: [{ id: 'R1', manual: false }] });
    const trayProblems = async () => (await runGate(pkg, o())).checks.find((c) => c.id === 'tray')!.problems;

    it('메뉴바 앱은 가짜 메뉴바로 시험하고 통과한다', async () => {
      trayApp();
      const r = await runGate(pkg, o());
      expect(failed(r), formatReport(r)).toEqual([]);
    });

    it('가짜도 진짜처럼 잘못된 인자를 거절한다', async () => {
      trayApp();
      write('scripts/show.sh', '#!/bin/zsh\necho x\n"$HACKMAC_TRAY" set --submenu "안 닫음" --item a "b"\n');
      expect(failed(await runGate(pkg, o()))).toEqual(['checks']);
    });

    it('선언·action·$HACKMAC_ACTION이 빠지면 걸린다', async () => {
      trayApp({ capabilities: {} });
      expect(await trayProblems()).toEqual([expect.stringContaining('capabilities에 "tray"')]);
      trayApp({ triggers: [{ kind: 'schedule', script: 'scripts/show.sh', name: '갱신', every: 60 }] });
      expect(await trayProblems()).toEqual([expect.stringContaining('action 트리거가 없음')]);
      trayApp();
      write('scripts/act.sh', '#!/bin/zsh\necho x\n');
      expect(await trayProblems()).toEqual([expect.stringContaining('$HACKMAC_ACTION')]);
      write('scripts/show.sh', '#!/bin/zsh\necho x\n');
      expect((await trayProblems())[0]).toContain('빈 아이콘만');
    });
  });

  describe('다른 앱 조작(mac)', () => {
    const macApp = (over: Record<string, unknown> = {}, perms: Record<string, unknown> = {}) => {
      write('manifest.json', JSON.stringify(manifest({
        capabilities: { mac: '>=1' }, settings: [], permissions: { network: [], automation: [], accessibility: false, fullDiskAccess: false, control: ['com.apple.Notes'], ...perms }, ...over,
      })));
      write('scripts/hi.sh', '#!/bin/zsh\nid=$("$HACKMAC_MAC" wait --app com.apple.Notes --role button --title 저장 --timeout 5 --id) || { echo "판단: 버튼 없음"; exit 1 }\necho "판단: $id 누름"\n"$HACKMAC_MAC" press "$id"\n');
      write('checks/R1-press.sh', '#!/bin/zsh\nmkdir -p "$HACKMAC_DATA_DIR/mac-stub"\nprint e7 > "$HACKMAC_DATA_DIR/mac-stub/wait"\nzsh "$HACKMAC_APP_DIR/scripts/hi.sh" || exit 1\n[[ "$(tail -1 "$HACKMAC_DATA_DIR/mac-stub.txt")" == $\'press\\te7\' ]]\n');
      write('checks/E1-nobutton.sh', '#!/bin/zsh\n! zsh "$HACKMAC_APP_DIR/scripts/hi.sh" && ! grep -q press "$HACKMAC_DATA_DIR/mac-stub.txt"\n');
    };
    const o = (caps: Record<string, number> = { popup: 1, mac: 1 }) => opts({ capabilities: caps, requirements: [{ id: 'R1', manual: false }] });
    const problems = async (caps?: Record<string, number>) => (await runGate(pkg, o(caps))).checks.find((c) => c.id === 'mac')!.problems;

    it('가짜 명령으로 시험하고 통과한다. 실패 경로 시험이 없으면 걸린다', async () => {
      macApp();
      const r = await runGate(pkg, o());
      expect(failed(r), formatReport(r)).toEqual([]);
      rmSync(join(pkg, 'checks/E1-nobutton.sh'));
      expect(failed(await runGate(pkg, o()))).toEqual(['baseline']);
    });

    it('선언하지 않은 대상과 능력을 짚는다. 창 읽기는 screen에 따로 적어야 한다', async () => {
      macApp({}, { control: ['com.apple.TextEdit'] });
      expect(await problems()).toEqual([expect.stringContaining('com.apple.Notes을 permissions.control에')]);
      macApp();
      write('scripts/hi.sh', '#!/bin/zsh\necho x\n"$HACKMAC_MAC" read --app com.apple.Notes --text\n');
      expect(await problems()).toEqual([expect.stringContaining('permissions.screen에')]);
      macApp({ capabilities: {} }, { control: [] });
      expect(await problems()).toContainEqual(expect.stringContaining('capabilities에 "mac"'));
      macApp();
      write('scripts/hi.sh', '#!/bin/zsh\necho x\n');
      expect(await problems()).toEqual([expect.stringContaining('쓰지 않는 허락')]);
    });

    it('System Events로 키를 치는 옛 방식을 막고 mac으로 안내한다. mac이 없는 HackMac에서는 막지 않는다', async () => {
      macApp({ capabilities: {} }, { control: [], accessibility: true, automation: ['System Events'] });
      write('scripts/hi.sh', '#!/bin/zsh\necho x\nosascript -e \'tell application "System Events" to keystroke "v" using command down\'\n');
      expect(await problems()).toEqual([expect.stringContaining('scripts/hi.sh:3'), expect.stringContaining('permissions.accessibility')]);
      expect(await problems({ popup: 1 })).toEqual([]);
    });
  });

  describe('여러 개 고르기(popup 2)', () => {
    const multiApp = (cap: string) => {
      write('manifest.json', JSON.stringify(manifest({ capabilities: { popup: cap }, settings: [] })));
      write('scripts/hi.sh', '#!/bin/zsh\npicked=$("$HACKMAC_POPUP" select --multi --index --title t --prompt p --ok o --cancel c --default b -- $\'묶음\\x1fa\' b c) || exit 0\necho "판단: $picked"\nprint -r -- "$picked" > "$HACKMAC_DATA_DIR/p.txt"\n');
      const run = (env: string, want: string) => `${env} zsh "$HACKMAC_APP_DIR/scripts/hi.sh" || exit 1\n[[ "$(cat "$HACKMAC_DATA_DIR/p.txt")" == ${want} ]] || { echo "${want} 아님"; exit 1; }\n`;
      write('checks/R1-pick.sh', `#!/bin/zsh\n${run('', '"2"')}${run("HACKMAC_STUB_SELECT=$'a\\nc'", "$'1\\n3'")}${run('HACKMAC_STUB_NONE=1', '""')}`);
    };
    const o = () => opts({ capabilities: { popup: 2 }, requirements: [{ id: 'R1', manual: false }] });

    it('가짜 팝업이 미리 체크·여러 개·하나도 안 고름을 흉내 낸다', async () => {
      multiApp('>=2');
      const r = await runGate(pkg, o());
      expect(failed(r), formatReport(r)).toEqual([]);
    });

    it('popup을 1로 선언하고 --multi를 쓰면 걸린다', async () => {
      multiApp('>=1');
      expect(failed(await runGate(pkg, o()))).toEqual(['popup']);
    });

    it('시험이 목록에 없는 것을 고르면 조용히 넘어가지 않는다', async () => {
      multiApp('>=2');
      write('checks/R1-pick.sh', '#!/bin/zsh\nHACKMAC_STUB_SELECT=없음 zsh "$HACKMAC_APP_DIR/scripts/hi.sh" >/dev/null\n[[ -e "$HACKMAC_DATA_DIR/p.txt" ]]\n');
      expect(failed(await runGate(pkg, o()))).toEqual(['checks']);
    });
  });
});
