#!/usr/bin/env node
'use strict';
// resources/bin/hackmac-tray(zsh)가 부르는 Node 클라이언트. 인자를 JSON으로 바꿔 HackMac 소켓에 보내는 것만 한다.
const net = require('node:net');

const fail = (message, code = 2) => {
  process.stderr.write(`hackmac-tray: ${message}\n`);
  process.exit(code);
};

function parse(argv) {
  const op = argv[0];
  if (op === 'clear') return { op };
  if (op !== 'set') fail(`알 수 없는 명령: ${op ?? '(없음)'} (set/clear 중 하나)`);
  const req = { op, items: [] };
  let sub = null;
  const add = (item) => (sub ? sub.items : req.items).push(item);
  let i = 1;
  const next = (flag) => {
    i += 1;
    if (i >= argv.length) fail(`${flag} 뒤에 값이 없음`);
    return argv[i];
  };
  for (; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--icon' || a === '--title' || a === '--tooltip') req[a.slice(2)] = next(a);
    else if (a === '--item') { const id = next(a); add({ type: 'action', id, label: next(a) }); }
    else if (a === '--info') add({ type: 'info', label: next(a) });
    else if (a === '--separator') add({ type: 'separator' });
    else if (a === '--submenu') {
      if (sub) fail('하위 메뉴 안에 하위 메뉴를 넣을 수 없음 — 먼저 --end');
      sub = { type: 'submenu', label: next(a), items: [] };
      req.items.push(sub);
    } else if (a === '--end') {
      if (!sub) fail('--submenu 없이 --end');
      sub = null;
    } else fail(`알 수 없는 옵션: ${a}`);
  }
  if (sub) fail('--submenu를 --end로 닫지 않음');
  return req;
}

const sockPath = process.env.HACKMAC_POPUP_SOCK;
if (!sockPath) fail('HACKMAC_POPUP_SOCK 환경변수가 없음');
const line = `${JSON.stringify({ kind: 'tray', token: process.env.HACKMAC_APP_TOKEN, ...parse(process.argv.slice(2)) })}\n`;

// HackMac이 막 뜰 때는 상주 앱이 소켓보다 먼저 돌 수 있다. 잠깐 기다려 다시 붙는다
const deadline = Date.now() + 3000;
function send() {
  const socket = net.connect(sockPath);
  let buffer = '';
  let connected = false;
  socket.on('connect', () => { connected = true; socket.end(line); });
  socket.on('data', (c) => { buffer += c.toString('utf8'); });
  socket.on('error', (err) => {
    if (!connected && Date.now() < deadline) setTimeout(send, 100);
    else fail(`소켓 연결 실패: ${err.message}`, 1);
  });
  socket.on('close', () => {
    if (!connected) return;
    let r;
    try { r = JSON.parse(buffer.split('\n')[0]); } catch { fail('HackMac의 답을 읽을 수 없음', 1); }
    if (!r.ok) fail(r.error || '거절됨', 1);
    process.exit(0);
  });
}
send();
