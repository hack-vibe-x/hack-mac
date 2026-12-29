/**
 * 능력 `mac`(다른 앱의 화면을 읽고 누르기)의 선언과 요청 모양. 조작은 별도 프로그램이 한다(resources/native/mac-helper).
 * 허락·금지는 그 프로그램이 다시 확인한다. 여기의 검사는 일찍, 알기 쉽게 알려 주려는 것이다.
 */
export const MAC_COMMANDS = ['windows', 'find', 'wait', 'press', 'set', 'front', 'key', 'type', 'read', 'click'] as const;
export type MacCommand = (typeof MAC_COMMANDS)[number];

/** 조작할 수 없는 앱. 이유는 resources/native/mac-helper/Consents.swift(두 목록이 같은지 mac.test.ts가 견준다) */
export const FORBIDDEN_TARGETS = [
  'com.apple.systempreferences', 'com.apple.keychainaccess', 'com.apple.Passwords', 'com.apple.SecurityAgent', 'com.apple.UserNotificationCenter',
  'com.apple.universalAccessAuthWarn', 'com.apple.coreservices.uiagent', 'com.apple.loginwindow', 'com.apple.LocalAuthentication.UIAgent',
  'com.1password.1password', 'com.agilebits.onepassword7', 'com.bitwarden.desktop', 'com.lastpass.LastPass', 'com.dashlane.dashlanephonefinal', 'org.keepassxc.keepassxc', 'in.sinew.Enpass-Desktop', 'me.proton.pass.electron',
  'com.apple.Terminal', 'com.apple.ScriptEditor2', 'com.apple.Automator', 'com.apple.shortcuts', 'com.googlecode.iterm2', 'dev.warp.Warp-Stable', 'com.mitchellh.ghostty', 'net.kovidgoyal.kitty', 'org.alacritty', 'com.github.wez.wezterm',
];
export const isForbiddenTarget = (id: string): boolean => {
  const x = id.toLowerCase();
  return x.startsWith('co.imaginefutures.hackmac') || FORBIDDEN_TARGETS.some((f) => f.toLowerCase() === x);
};

const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]*(\.[A-Za-z0-9_-]+)+$/;
/** 선언(permissions.control·screen)의 문제. 비어 있으면 괜찮다 */
export const targetProblems = (field: string, v: unknown): string[] => {
  if (!Array.isArray(v)) return [`${field}: 번들 id 배열이어야 함`];
  return v.flatMap((id, i) =>
    typeof id !== 'string' || !BUNDLE_ID_RE.test(id) ? [`${field}[${i}]: 앱의 번들 id여야 함(예: com.apple.Notes)`] : isForbiddenTarget(id) ? [`${field}[${i}]: ${id}는 조작할 수 없는 앱`] : [],
  );
};

export interface MacScope { control: string[]; screen: string[] }

/** 도우미의 답. code: usage·refused·notfound·changed·stopped·failed */
export type MacReply = { ok: true; result: unknown } | { ok: false; code: string; error: string };
export const macError = (code: string, error: string): MacReply => ({ ok: false, code, error });

const STRINGS = ['app', 'role', 'title', 'contains', 'window', 'id', 'text', 'key'];
const NUMBERS = ['timeout', 'limit', 'x', 'y'];

/** 스크립트가 보낸 요청(신뢰하지 않는다)을 아는 칸만 남겨 도우미에 넘길 모양으로 */
export const parseMacRequest = (raw: unknown): { ok: true; cmd: MacCommand; args: Record<string, string | number | boolean> } | { ok: false; reply: MacReply } => {
  const bad = (m: string) => ({ ok: false as const, reply: macError('usage', m) });
  if (typeof raw !== 'object' || raw === null) return bad('요청을 읽을 수 없음');
  const { cmd, args } = raw as { cmd?: unknown; args?: unknown };
  if (!MAC_COMMANDS.includes(cmd as MacCommand)) return bad(`모르는 명령: ${String(cmd)}`);
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries((args ?? {}) as Record<string, unknown>)) {
    if (STRINGS.includes(k) && typeof v === 'string' && v.length <= 20_000) out[k] = v;
    else if (NUMBERS.includes(k) && typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (k === 'gone' && typeof v === 'boolean') out[k] = v;
    else return bad(`모르는 옵션이거나 값이 맞지 않음: ${k}`);
  }
  return { ok: true, cmd: cmd as MacCommand, args: out };
};
