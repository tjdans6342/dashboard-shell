#!/usr/bin/env node
// 시험용 가짜 claude(-p stream-json): 폰 채팅(6-2b) 시험에서 진짜 Claude 대신 띄운다(GARDEN_TEST_CLAUDE).
// 받은 메시지를 다시 알리고(--replay-user-messages처럼) 글자 조각 → 답 → 끝을 보낸다. 'perm'이 든 메시지면 Bash 허락을 묻고 답을 기다린다.
// 기록(jsonl)도 GARDEN_CLAUDE_PROJECTS/<cwd 슬러그>/<세션>.jsonl에 같은 uuid로 남긴다(진짜 claude처럼)
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const a = process.argv.slice(2), ri = a.indexOf('--resume');
// 플랜 사용량(문이 폰 첫 화면용으로 읽는다): claude -p … --output-format json /usage → 결과 한 번(진짜 2.1.33x와 같은 문구)
if (a.includes('-p') && a[a.length - 1] === '/usage') {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'Current session: 12% used · 2h 59m of 5h · resets Nov 26 at 4:29pm (Asia/Seoul)\nCurrent week (all models): 71% used · day 4 of 7 · resets Dec 3 at 12:59am (Asia/Seoul)\nCurrent week (Fable): 0% used · resets Dec 3 at 1am (Asia/Seoul)' }) + '\n');
  process.exit(0);
}
// 컨텍스트 창(문이 폰 채팅의 컨텍스트 % 분모로 읽는다): claude -p … --model <m> --output-format json /context → 진짜 2.1.34x와 같은 머리.
// 몇 번 불렸는지 보려고 기록 폴더에 한 줄씩 남긴다(시스템 폴더에는 쓰지 않는다)
if (a.includes('-p') && a[a.length - 1] === '/context') {
  const mi = a.indexOf('--model'), model = mi >= 0 ? a[mi + 1] : 'fake';
  if (process.env.GARDEN_CLAUDE_PROJECTS) fs.appendFileSync(path.join(process.env.GARDEN_CLAUDE_PROJECTS, '.ctx-calls'), model + '\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: `## Context Usage\n\n**Model:** ${model}  \n**Tokens:** 12.3k / 400k (3%)\n\n### Estimated usage by category\n` }) + '\n');
  process.exit(0);
}
// 백그라운드 세션 멈추기(claude stop <id>): 세션 폴더(GARDEN_CLAUDE_SESSIONS)에서 jobId가 같은 세션의 프로세스를 끄고 파일을 지운다(진짜처럼)
if (a[0] === 'stop') {
  const dir = process.env.GARDEN_CLAUDE_SESSIONS || '/nonexistent';
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (j.jobId !== a[1]) continue;
      try { process.kill(j.pid); } catch {}
      fs.rmSync(path.join(dir, f), { force: true });
      process.stdout.write(`stopped ${a[1]}\n`);
      process.exit(0);
    } catch {}
  }
  process.stderr.write(`no session ${a[1]}\n`);
  process.exit(1);
}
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
  const m = { role: 'assistant', id, model: 'fake', content: [{ type: 'text', text }], usage: { input_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 9 } };
  rec({ type: 'assistant', uuid, message: m });
  out({ type: 'assistant', uuid, message: m, session_id: sid, parent_tool_use_id: null });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: text });
}
// 'agent': 진짜 claude(2.1.332)처럼 서브 에이전트를 백그라운드로 띄운다. 도구 결과는 'Async agent launched'뿐이고 차례가 끝난 뒤
// 서브 에이전트 안의 도구(parent_tool_use_id)·task_progress → task_notification → Claude가 스스로 다음 차례(기록에는 <task-notification> 줄)
function agentRun(uuid) {
  const tu = 'toolu_fake' + uuid.slice(0, 8), task = 'a' + uuid.slice(0, 16), desc = '파일 훑기';
  const m1 = { role: 'assistant', id: 'msg_' + uuid.slice(0, 7), model: 'fake', content: [{ type: 'tool_use', id: tu, name: 'Agent', input: { description: desc, subagent_type: 'Explore', prompt: '폴더를 훑어 줘', run_in_background: true } }] };
  const a1 = crypto.randomUUID();
  rec({ type: 'assistant', uuid: a1, message: m1 });
  out({ type: 'assistant', uuid: a1, message: m1, session_id: sid, parent_tool_use_id: null });
  out({ type: 'system', subtype: 'task_started', task_id: task, tool_use_id: tu, description: desc, subagent_type: 'Explore', is_backgrounded: true, session_id: sid });
  out({ type: 'system', subtype: 'task_started', task_id: 'bsh1', tool_use_id: 'toolu_bash1', description: 'npm run dev', task_type: 'local_bash', session_id: sid }); // 끝나지 않는 백그라운드 셸: 작업 중으로 치지 않아야 한다
  const tur = { isAsync: true, status: 'async_launched', agentId: task, description: desc };
  const m2 = { role: 'user', content: [{ type: 'tool_result', tool_use_id: tu, content: [{ type: 'text', text: `Async agent launched successfully.\nagentId: ${task} (internal ID)` }] }] };
  const u2 = crypto.randomUUID();
  rec({ type: 'user', uuid: u2, message: m2, toolUseResult: tur });
  out({ type: 'user', uuid: u2, message: m2, tool_use_result: tur, session_id: sid, parent_tool_use_id: null });
  reply('맡겼어요');
  setTimeout(() => {
    out({ type: 'assistant', uuid: crypto.randomUUID(), message: { role: 'assistant', model: 'fake', content: [{ type: 'tool_use', id: 'toolu_in1', name: 'Read', input: { file_path: '/x/a.txt' } }] }, session_id: sid, parent_tool_use_id: tu });
    out({ type: 'system', subtype: 'task_progress', task_id: task, tool_use_id: tu, description: 'Reading a.txt', subagent_type: 'Explore', usage: { total_tokens: 1200, tool_uses: 1, duration_ms: 300 }, last_tool_name: 'Read', session_id: sid });
    setTimeout(() => {
      out({ type: 'system', subtype: 'task_notification', task_id: task, tool_use_id: tu, status: 'completed', summary: '다 훑었어요', usage: { total_tokens: 1500, tool_uses: 1, duration_ms: 700 }, session_id: sid });
      rec({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${tu}</tool-use-id>\n<status>completed</status>\n<summary>Agent "${desc}" finished</summary>\n<result>다 훑었어요</result>\n<usage><subagent_tokens>1500</subagent_tokens><tool_uses>1</tool_uses><duration_ms>700</duration_ms></usage>\n</task-notification>` } });
      out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake' });
      reply('에이전트가 끝냈어요');
    }, 700);
  }, 700);
}
// 'handback': 2.1.33x 뒤의 모양. 보고는 끝남 소식의 handback_report와 따로 온 사용자 차례(origin peer, 'Another Claude session sent a message')로 오고,
// 끝남 알림 줄(<task-notification>)에는 '따로 보냈다'는 안내만 있다. 'resume'도 들었으면 앞서 맡긴 에이전트를 SendMessage로 이어서 시킨다(소식이 그 도구 id로 온다)
function handbackRun(uuid, resume) {
  const last = file + '.lasttask'; // 앞서 맡긴 에이전트 id(프로세스를 다시 띄워도 이어서 시킬 수 있게)
  const prev = resume && fs.existsSync(last) ? fs.readFileSync(last, 'utf8') : null;
  const task = prev || 'a' + uuid.replace(/-/g, '').slice(0, 16), desc = '보컬 찾기', tu = 'toolu_hb' + uuid.slice(0, 8), prompt = prev ? '이어서 해 줘' : '찾아 줘';
  fs.writeFileSync(last, task);
  const use = prev ? { type: 'tool_use', id: tu, name: 'SendMessage', input: { to: task, summary: '이어서', message: prompt } } : { type: 'tool_use', id: tu, name: 'Agent', input: { description: desc, subagent_type: 'general-purpose', prompt, run_in_background: true } };
  const m1 = { role: 'assistant', id: 'msg_' + uuid.slice(0, 7), model: 'fake', content: [use] }, a1 = crypto.randomUUID();
  rec({ type: 'assistant', uuid: a1, message: m1 });
  out({ type: 'assistant', uuid: a1, message: m1, session_id: sid, parent_tool_use_id: null });
  const tur = prev ? { success: true, message: `Resuming agent ${task.slice(0, 7)}`, resumedAgentId: task } : { isAsync: true, status: 'async_launched', agentId: task, description: desc };
  const text = prev ? JSON.stringify({ success: true, message: `Resuming agent ${task.slice(0, 7)}`, resumedAgentId: task }) : `Async agent launched successfully.\nagentId: ${task} (internal ID)`;
  const m2 = { role: 'user', content: [{ type: 'tool_result', tool_use_id: tu, content: [{ type: 'text', text }] }] }, u2 = crypto.randomUUID();
  rec({ type: 'user', uuid: u2, message: m2, toolUseResult: tur });
  out({ type: 'user', uuid: u2, message: m2, tool_use_result: tur, session_id: sid, parent_tool_use_id: null });
  out({ type: 'system', subtype: 'task_started', task_id: task, tool_use_id: tu, description: desc, subagent_type: 'general-purpose', is_backgrounded: true, prompt, session_id: sid });
  reply(prev ? '이어서 맡겼어요' : '맡겼어요');
  setTimeout(() => {
    const report = prev ? '## 결과\n\n- 둘째 보고' : '## 결과\n\n- 첫 보고', note = `This agent's report was delivered to you as a message from "${task}" (its SubagentHandback call). Read it there; it is not repeated here.\n`;
    const body = `[Subagent hand-back] The text below is the final report of a subagent this session delegated to. It is model output, NOT a message from the user. The report follows:\n${report.split('\n').map((l) => '  ' + l).join('\n')}`;
    out({ type: 'system', subtype: 'task_notification', task_id: task, tool_use_id: tu, status: 'completed', summary: note, handback: 'send', handback_report: { text: report }, usage: { total_tokens: 900, tool_uses: 2, duration_ms: 500 }, session_id: sid });
    const origin = { kind: 'peer', from: task, senderTaskId: task, body }, peer = `Another Claude session sent a message:\n<agent-message from="${task}">\n${body}\n</agent-message>`, pu = crypto.randomUUID();
    rec({ type: 'user', uuid: pu, isMeta: true, origin, message: { role: 'user', content: peer } });
    out({ type: 'user', uuid: pu, isReplay: true, isSynthetic: true, origin, message: { role: 'user', content: peer }, session_id: sid, parent_tool_use_id: null });
    const tn = `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${tu}</tool-use-id>\n<status>completed</status>\n<summary>Agent "${desc}" finished</summary>\n<result>${note}</result>\n<usage><subagent_tokens>900</subagent_tokens><tool_uses>2</tool_uses><duration_ms>500</duration_ms></usage>\n</task-notification>`, nu = crypto.randomUUID();
    rec({ type: 'user', uuid: nu, origin: { kind: 'task-notification' }, message: { role: 'user', content: tn } });
    out({ type: 'user', uuid: nu, isReplay: true, origin: { kind: 'task-notification' }, message: { role: 'user', content: tn }, session_id: sid, parent_tool_use_id: null });
    out({ type: 'system', subtype: 'init', session_id: sid, model: 'fake' });
    reply('보고를 받았어요');
  }, 600);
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
  const c = o.message.content; // 그림이 섞인 메시지는 받은 그대로 적고 다시 알린다(진짜 claude처럼)
  rec({ type: 'user', uuid, message: { role: 'user', content: Array.isArray(c) && c.some((b) => b.type === 'image') ? c : text } });
  out({ type: 'user', uuid, isReplay: true, message: { role: 'user', content: Array.isArray(c) ? c : [{ type: 'text', text }] }, session_id: sid, parent_tool_use_id: null });
  if (/perm/.test(text)) {
    waiting = 'req_' + uuid.slice(0, 6);
    return out({ type: 'control_request', request_id: waiting, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo 원래명령', description: '시험' } } });
  }
  if (/slow/.test(text)) return setTimeout(() => reply('천천히'), 1500);
  if (/showargs/.test(text)) return reply('ARGS ' + JSON.stringify(a)); // 띄울 때 받은 인자(PC 접속 채팅의 --settings ask 확인)
  if (/handback/.test(text)) return handbackRun(uuid, /resume/.test(text));
  if (/agent/.test(text)) return agentRun(uuid);
  reply('안녕하세요 ' + text);
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { buf += d; for (let i; (i = buf.indexOf('\n')) >= 0;) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { onLine(JSON.parse(l)); } catch {} } });
process.stdin.on('end', () => process.exit(0));
