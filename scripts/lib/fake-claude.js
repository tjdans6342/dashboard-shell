#!/usr/bin/env node
// 시험용 가짜 claude(-p stream-json): 폰 채팅(6-2b) 시험에서 진짜 Claude 대신 띄운다(GARDEN_TEST_CLAUDE).
// 받은 메시지를 다시 알리고(--replay-user-messages처럼) 글자 조각 → 답 → 끝을 보낸다. 'perm'이 든 메시지면 Bash 허락을 묻고 답을 기다린다.
// 기록(jsonl)도 GARDEN_CLAUDE_PROJECTS/<cwd 슬러그>/<세션>.jsonl에 같은 uuid로 남긴다(진짜 claude처럼)
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const a = process.argv.slice(2), ri = a.indexOf('--resume');
const sid = ri >= 0 ? a[ri + 1] : crypto.randomUUID();
const cwd = process.cwd().normalize('NFC'); // 진짜 claude처럼 모아 쓴 한글로(자식 프로세스의 cwd는 풀어 쓴 꼴로 온다)
const dir = path.join(process.env.GARDEN_CLAUDE_PROJECTS || '/nonexistent', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, sid + '.jsonl');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const rec = (o) => fs.appendFileSync(file, JSON.stringify({ ...o, sessionId: sid, cwd, timestamp: new Date().toISOString() }) + '\n');
let inited = false, waiting = null, buf = '';
function reply(text) {
  const uuid = crypto.randomUUID(), id = 'msg_' + uuid.slice(0, 8);
  for (const ch of [text.slice(0, 2), text.slice(2)]) out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ch } }, session_id: sid });
  const m = { role: 'assistant', id, model: 'fake', content: [{ type: 'text', text }] };
  rec({ type: 'assistant', uuid, message: m });
  out({ type: 'assistant', uuid, message: m, session_id: sid, parent_tool_use_id: null });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: text });
}
function onLine(o) {
  if (o.type === 'control_response' && waiting && o.response?.request_id === waiting) {
    waiting = null;
    const r = o.response.response;
    return reply(r.behavior === 'allow' ? `허락됨:${r.updatedInput?.command}` : `거부됨:${r.message}`);
  }
  if (o.type !== 'user') return;
  if (!inited) { inited = true; out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake' }); }
  const text = typeof o.message.content === 'string' ? o.message.content : o.message.content.map((b) => b.text || '').join('');
  const uuid = crypto.randomUUID();
  rec({ type: 'user', uuid, message: { role: 'user', content: text } });
  out({ type: 'user', uuid, isReplay: true, message: { role: 'user', content: [{ type: 'text', text }] }, session_id: sid, parent_tool_use_id: null });
  if (/perm/.test(text)) {
    waiting = 'req_' + uuid.slice(0, 6);
    return out({ type: 'control_request', request_id: waiting, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo 원래명령', description: '시험' } } });
  }
  if (/slow/.test(text)) return setTimeout(() => reply('천천히'), 1500);
  reply('안녕하세요 ' + text);
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { buf += d; for (let i; (i = buf.indexOf('\n')) >= 0;) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { onLine(JSON.parse(l)); } catch {} } });
process.stdin.on('end', () => process.exit(0));
