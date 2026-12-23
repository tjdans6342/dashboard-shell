// 채팅 claude(headless)를 띄우는 명령과 대화 기록 읽기: 맥 앱(main.js)과 Garden Gate의 문(remote/agent.js, 폰 채팅 6-2b)이 함께 쓴다.
// 두 곳이 같은 대화를 이어 쓰므로 띄우는 방식·기록을 읽는 방식이 갈라지지 않게 한 곳에 둔다
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { logDirs, logTail, logAsk, harnessTurn } = require('./claude-log');

const CHAT_PERMS = ['auto', 'manual', 'acceptEdits', 'plan', 'bypassPermissions'];
const CHAT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const SID_RE = /^[0-9a-f-]{36}$/;
const PROJECTS = () => process.env.GARDEN_CLAUDE_PROJECTS || path.join(os.homedir(), '.claude', 'projects'); // 시험: 임시 폴더

// 대화마다 띄워 두는 claude. --replay-user-messages: 답하는 중에 보낸 메시지가 실제로 전달될 때(다음 틈) 다시 알려 준다.
// 허용 목록에 없는 도구는 --permission-prompt-tool stdio로 control_request(can_use_tool)가 오고, 화면이 control_response로 답한다
function chatCommand(opts = {}, sessionId = null, bin = 'claude') {
  const perm = CHAT_PERMS.includes(opts.perm) ? opts.perm : 'acceptEdits';
  let args = `${bin} -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --replay-user-messages --permission-mode ${perm} --permission-prompt-tool stdio`;
  if (/^[\w.-]{1,40}$/.test(opts.model || '')) args += ` --model ${opts.model}`;
  if (CHAT_EFFORTS.includes(opts.effort)) args += ` --effort ${opts.effort}`;
  // PC 접속(손님)의 채팅: 미리 허락해 둔 규칙(allow)도 묻게(ask가 allow를 이긴다, 2.1.34x 실제 claude로 확인). 허락은 폰에서 받는다
  if (Array.isArray(opts.ask) && opts.ask.length) args += ` --settings '${JSON.stringify({ permissions: { ask: opts.ask } }).replace(/'/g, "'\\''")}'`;
  return args + (SID_RE.test(sessionId || '') ? ` --resume ${sessionId}` : '');
}

const stripTags = (s) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
// claude가 남긴 ~/.claude/projects/<폴더>/<세션id>.jsonl
function sessionFile(sessionId) {
  if (!SID_RE.test(sessionId || '')) return null;
  const base = PROJECTS();
  try {
    for (const d of fs.readdirSync(base)) {
      const f = path.join(base, d, sessionId + '.jsonl');
      if (fs.existsSync(f)) return f;
    }
  } catch {}
  return null;
}
// Claude Code는 마지막 대화 후 cleanupPeriodDays(기본 30일)가 지난 기록을 지운다
function cleanupDays() {
  try {
    const n = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')).cleanupPeriodDays;
    if (Number.isFinite(n) && n > 0) return n;
  } catch {}
  return 30;
}
// 기록 끝부분(128KB)의 마지막 이름 줄: 대화 목록을 열 때 대화마다 읽는다(기록 전체는 수백 MB일 수 있다).
// Claude Code는 이름을 대화 중에 계속 다시 적어서(한 기록에 같은 이름 911줄, 2026-11-25 확인) 끝부분에 거의 늘 있다
async function tailTitle(f) {
  let fh;
  try {
    fh = await fs.promises.open(f, 'r');
    const { size } = await fh.stat(), n = Math.min(size, 128 * 1024), buf = Buffer.alloc(n);
    await fh.read(buf, 0, n, size - n);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].startsWith('{"type":"custom-title"')) continue;
      try { const t = JSON.parse(lines[i]).customTitle; if (t) return t; } catch {}
    }
  } catch {} finally { await fh?.close().catch(() => {}); }
  return null;
}

/* 서브 에이전트(Agent·Task 도구, 6-2b 마무리): 맥·폰 채팅이 '무엇을 맡겼고 어디까지 했는지'를 카드로 그린다.
   실시간으로는 system task_started → task_progress(지금 하는 일·도구 수·토큰) → task_notification(보고)가 온다(2.1.332 확인).
   앞에서 돈 것(기본)은 그 차례 안에서 끝나고 도구 결과에 보고가 담긴다. 백그라운드로 띄운 것은 도구 결과가 'Async agent launched'뿐이고,
   차례가 끝난 뒤에도 돌다가 끝나면 Claude가 스스로 다음 차례를 시작한다(기록에는 사용자 차례로 '<task-notification>' 줄) */
const AGENT_TOOLS = ['Agent', 'Task'];
const taskSt = (s) => (s === 'completed' ? 'done' : s === 'failed' ? 'fail' : s === 'killed' || s === 'stopped' || s === 'cancelled' ? 'stop' : 'done');
const num = (v) => (Number.isFinite(+v) && +v > 0 ? +v : null);
// Claude Code가 보고를 안내 글('[Subagent hand-back] … The report follows:')로 감싸고 줄마다 두 칸 들여 쓴다
function unwrapReport(t) {
  const i = t.indexOf('The report follows:\n');
  const r = i >= 0 ? t.slice(i + 20).replace(/\nagentId: [\s\S]*$/, '').replace(/\n?<\/agent-message>\s*$/, '').replace(/^ {2}/gm, '') : t;
  return r.replace(/<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>/g, '').replace(/\n<usage>[\s\S]*$/, '').trim();
}
/** 에이전트 도구 결과 → { bg, st, report, tokens, tools, ms }. 에이전트 결과가 아니면 null(known: 도구 이름이 Agent·Task임을 아는 곳)
 *  SendMessage로 멈춘 서브 에이전트를 이어서 시킨 것(resumedAgentId)도 백그라운드로 띄운 것과 같다
 *  @param {string} text  도구 결과 글  @param {object} [tur]  기록의 toolUseResult(실시간은 tool_use_result) */
function agentOut(text, tur, known = false) {
  const t = String(text || '');
  if (tur?.isAsync || tur?.resumedAgentId || /^Async agent launched/.test(t)) return { bg: true, st: 'run' };
  if (!known && !tur?.agentId && !t.includes('[Subagent hand-back]')) return null;
  const report = Array.isArray(tur?.content) ? unwrapReport(tur.content.map((x) => x.text || '').join('')) : unwrapReport(t);
  return { bg: false, st: tur?.status ? taskSt(tur.status) : 'done', report: report.slice(0, 20000), tokens: num(tur?.totalTokens), tools: num(tur?.totalToolUseCount), ms: num(tur?.totalDurationMs) };
}
/* 2.1.33x 뒤로 백그라운드 서브 에이전트의 보고는 끝남 알림에 없고('…delivered to you as a message from …'), 따로 사용자 차례로 온다:
   'Another Claude session sent a message: <agent-message from="<task id>">[Subagent hand-back] …'(기록은 isMeta, origin peer).
   실시간 출력의 task_notification에는 같은 보고가 handback_report.text로 실려 온다 */
const HANDBACK_NOTE = /report was delivered to you as a message/;
/** 사용자 차례가 서브 에이전트의 보고면 { task, report } 아니면 null */
function handbackOf(o) {
  if (o?.origin?.kind !== 'peer') return null;
  const c = o.message?.content, body = typeof o.origin.body === 'string' ? o.origin.body : typeof c === 'string' ? c : '';
  if (!body.includes('[Subagent hand-back]')) return null;
  const task = o.origin.from || o.origin.senderTaskId || (body.match(/<agent-message from="([^"]+)"/) || [])[1];
  return task ? { task, report: unwrapReport(body).slice(0, 20000) } : null;
}
/** 실시간 task_notification → 보고 글(따로 보냈다는 안내면 handback_report, 그것도 없으면 '') */
const noteReport = (o) => o?.handback_report?.text || (HANDBACK_NOTE.test(o?.summary || '') ? '' : o?.summary || '');
/** 백그라운드 에이전트가 끝났다는 줄(기록의 사용자 차례) → { id(도구 id), st, report, tokens, tools, ms } 아니면 null */
function taskNote(s) {
  if (typeof s !== 'string' || !/^\s*<task-notification>/.test(s)) return null;
  const g = (k) => (s.match(new RegExp(`<${k}>([\\s\\S]*?)</${k}>`)) || [])[1];
  const id = g('tool-use-id');
  if (!id) return null;
  const result = (g('result') || '').trim();
  return { id, task: g('task-id') || null, st: taskSt(g('status')), report: HANDBACK_NOTE.test(result) ? '' : result.slice(0, 20000), tokens: num(g('subagent_tokens')), tools: num(g('tool_uses')), ms: num(g('duration_ms')) };
}

/** 이어서 시킨 서브 에이전트 카드의 입력(설명 뒤에 '이어서', 맡긴 일 = 보낸 말) */
const resumeInput = (base, message) => ({ description: `${base?.description || '맡긴 일'} · 이어서`, subagent_type: base?.subagent_type, prompt: typeof message === 'string' ? message : '' });
/** 저장된 대화를 말풍선용으로 줄인다. uuid = 기록 줄 id(실시간 출력의 uuid와 같다: 폰이 겹치지 않게 그린다)
 *  @param {string} sessionId  @param {{images?: boolean}} [o]  images: false면 그림(data:)을 빼고 수만 남긴다(폰) */
const HIST_MAX = 400; // 말풍선으로 되살리는 것은 마지막 400개까지
const LOG_MAX = 256 << 20; // 기록에서 찾을 때 읽는 끝부분(글자 수 한도 512MB 아래)
function historyOf(sessionId, o = {}) {
  const file = sessionFile(sessionId);
  if (!file) return null;
  // 기록 끝부터 읽는다: 보이는 것은 마지막 400개뿐인데 기록은 그림·도구 결과로 수백 MB가 되기도 한다
  // (2026-12-13: 545MB 대화를 통째로 읽다 글자 수 한도에 걸려 채팅에 아무것도 안 보였다). 끝 16MB로 모자라면 넓혀 다시(256MB까지)
  for (let max = 16 << 20; ; max *= 4) {
    const t = logTail(file, max), h = historyText(t.text, o);
    if (t.cut && h.out.length < HIST_MAX && max < LOG_MAX) continue;
    const res = h.out.slice(-HIST_MAX);
    if (t.cut || h.out.length > HIST_MAX) res.unshift({ role: 'note', text: '앞의 대화는 길어서 화면에서 생략했어요' });
    if (h.title) res.push({ role: 'title', text: h.title }); // 채팅 목록·이름 칩도 터미널 /rename과 같은 이름으로
    if (h.ctx) res.push({ role: 'ctx', tokens: h.ctx });
    if (h.lastModel) res.push({ role: 'model', model: h.lastModel }); // 채팅 하단에 이 대화의 모델을 보여준다
    return res;
  }
}
function historyText(text, o) {
  const pics = (arr) => (o.images === false ? [] : arr);
  const out = [], names = new Map(); // names: 도구 id → 이름(에이전트 결과를 알아보려고)
  // 서브 에이전트: 도구 id → 맡긴 입력, 에이전트 id → 맡긴 입력(SendMessage로 이어서 시킨 것을 카드로),
  // 에이전트 id → 지금 실행 { id: 카드(도구) id, note: 그 실행의 끝남 줄 }, 에이전트 id → 끝남 줄보다 먼저 온 보고
  const agentIn = new Map(), agents = new Map(), runOf = new Map(), handed = new Map();
  let lastModel = null, ctx = 0, title = null; // ctx: 마지막 답 때 컨텍스트에 든 토큰 · title: 마지막 이름(/rename·Garden 이름 바꾸기)
  for (const line of text.split('\n')) {
    let o2;
    try { o2 = JSON.parse(line); } catch { continue; }
    const uuid = o2.uuid || null;
    if (o2.type === 'custom-title') { if (o2.customTitle) title = o2.customTitle; continue; }
    const hb = o2.type === 'user' && handbackOf(o2); // 서브 에이전트의 보고: 말풍선이 아니라 그 카드의 결과로(끝남 줄 앞뒤 어디든 온다)
    if (hb) { const run = runOf.get(hb.task); if (run?.note && !run.note.report) run.note.report = hb.report; else handed.set(hb.task, hb.report); continue; }
    if (o2.isMeta || o2.isSidechain || o2.isCompactSummary || o2.isVisibleInTranscriptOnly) continue;
    // /usage 같은 기본 명령의 결과, /compact의 경계
    if (o2.type === 'system') {
      if (o2.subtype === 'compact_boundary') out.push({ role: 'note', text: '대화를 요약했습니다', uuid });
      const m = o2.subtype === 'local_command' && String(o2.content || '').match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
      if (m && m[1].trim()) out.push({ role: 'out', text: m[1].trim(), uuid });
      continue;
    }
    if (o2.type !== 'user' && o2.type !== 'assistant') continue;
    const content = o2.message?.content;
    const note = o2.type === 'user' && taskNote(typeof content === 'string' ? content : Array.isArray(content) && content.length === 1 ? content[0]?.text : null);
    if (note) {
      if (!note.report && handed.has(note.task)) { note.report = handed.get(note.task); handed.delete(note.task); }
      const e = { role: 'task', ...note };
      out.push(e);
      const run = note.task && runOf.get(note.task);
      if (run && run.id === note.id) run.note = e;
      continue;
    }
    if (o2.type === 'user' && harnessTurn(o2)) continue; // 그 밖에 Claude Code가 넣은 차례(Monitor 알림 등)도 내 말풍선이 아니다
    if (typeof content === 'string') {
      const stdout = content.match(/^<local-command-stdout>([\s\S]*?)<\/local-command-stdout>$/);
      if (stdout) { if (stdout[1].trim() && stdout[1].trim() !== 'Compacted') out.push({ role: 'out', text: stdout[1].trim(), uuid }); continue; }
      const cmd = content.match(/<command-name>(\/[^<]+)<\/command-name>/);
      const args = content.match(/<command-args>([^<]*)<\/command-args>/);
      const text = cmd ? `${cmd[1]} ${args ? args[1] : ''}`.trim() : stripTags(content);
      if (!text || text.startsWith('<')) continue;
      // 기록에는 /compact 명령이 요약 경계 뒤에 적히므로 앞으로 옮긴다
      if (text === '/compact' && out.at(-1)?.role === 'note') out.splice(out.length - 1, 0, { role: 'user', text, images: [], uuid });
      else out.push({ role: 'user', text, images: [], uuid });
      continue;
    }
    if (!Array.isArray(content)) continue;
    if (o2.type === 'user') {
      // 글 조각은 이미지 사이사이에 오므로 줄바꿈 없이 그대로 잇는다 ("이거 [Image #1]" + " 처럼")
      const text = stripTags(content.filter((b) => b.type === 'text').map((b) => b.text).join('')); // 조각마다 다듬으면 "[Image #1]" 뒤 줄바꿈·띄어쓰기가 사라졌다
      const imgs = content.filter((b) => b.type === 'image' && b.source?.data);
      const images = pics(imgs.map((b) => `data:${b.source.media_type};base64,${b.source.data}`));
      if (text || imgs.length) out.push({ role: 'user', text, images, pics: imgs.length, uuid });
      for (const b of content) {
        if (b.type !== 'tool_result') continue;
        const r = Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('\n') : String(b.content ?? '');
        const images = pics(Array.isArray(b.content) ? b.content.filter((x) => x.type === 'image' && x.source?.data).map((x) => `data:${x.source.media_type};base64,${x.source.data}`) : []);
        const agent = AGENT_TOOLS.includes(names.get(b.tool_use_id)) ? agentOut(r, content.length === 1 ? o2.toolUseResult : null, true) : null;
        const aid = agent && content.length === 1 && (o2.toolUseResult?.agentId || o2.toolUseResult?.resumedAgentId);
        if (aid) { if (agentIn.has(b.tool_use_id)) agents.set(aid, agentIn.get(b.tool_use_id)); runOf.set(aid, { id: b.tool_use_id, note: null }); }
        if (agent) { const { report, ...meta } = agent; out.push({ role: 'result', id: b.tool_use_id, out: report || '', err: !!b.is_error, images, agent: meta }); }
        else out.push({ role: 'result', id: b.tool_use_id, out: r.slice(0, 4000), err: !!b.is_error, images });
      }
    } else {
      if (o2.message?.model && o2.message.model !== '<synthetic>') {
        lastModel = o2.message.model;
        const u = o2.message.usage;
        if (u) ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      }
      content.forEach((b, i) => {
        if (b.type === 'text' && b.text.trim()) out.push({ role: 'ai', text: b.text, uuid, i });
        else if (b.type === 'tool_use') {
          // 멈춘 서브 에이전트에게 SendMessage로 이어서 시킨 것: 실시간 소식(task_*)이 이 도구 id로 오므로 에이전트 카드로 그린다
          const base = b.name === 'SendMessage' && agents.get(b.input?.to);
          const name = base ? 'Agent' : b.name, input = base ? resumeInput(base, b.input.message) : b.input;
          names.set(b.id, name);
          if (AGENT_TOOLS.includes(b.name)) agentIn.set(b.id, b.input);
          out.push({ role: 'tool', id: b.id, name, input, uuid, i, ...(AGENT_TOOLS.includes(name) && Date.parse(o2.timestamp) ? { at: Date.parse(o2.timestamp) } : {}) }); // at: 서브 에이전트를 맡긴 시각(나중에 연 화면의 경과 시간)
        }
      });
    }
  }
  // 끝남 줄이 아직 기록에 없는 실행(보고만 먼저 적힘): 그 실행의 카드를 끝남으로
  for (const [task, report] of handed) { const run = runOf.get(task); if (run && !run.note) out.push({ role: 'task', id: run.id, task, st: 'done', report }); }
  return { out, title, ctx, lastModel };
}
// 첫 요청: 이름이 없는 대화의 목록 이름(기록 앞 256KB)
async function firstAsk(f) {
  let fh;
  try {
    fh = await fs.promises.open(f, 'r');
    const buf = Buffer.alloc(256 * 1024), { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    for (const l of buf.subarray(0, bytesRead).toString('utf8').split('\n')) {
      if (!l.startsWith('{"') || !l.includes('"type":"user"')) continue;
      let o;
      try { o = JSON.parse(l); } catch { continue; }
      if (o.isMeta || o.isSidechain) continue;
      const a = logAsk(o.message?.content);
      if (a) return a;
    }
  } catch {} finally { await fh?.close().catch(() => {}); }
  return '';
}
/** 그 폴더(cwd, 하위 폴더에서 켠 것 포함)의 최근 대화: 기록 파일 최근 limit개 + keep(맥 채팅 목록에 있던 대화)은 그 밖이어도.
 *  폰 채팅 목록(문)과 맥 채팅 목록(앱)이 같은 것을 본다(2026-11-25 사용자와 정함: 폰·터미널에서 시작한 대화도 맥 목록에).
 *  이름은 /rename·Garden 이름 바꾸기(named) → 첫 요청. 이름은 파일 시각이 그대로면 다시 읽지 않는다 */
const titleMemo = new Map(); // 파일 → { m, title, named }
async function recentConvs(cwd, { limit = 30, keep = [] } = {}) {
  const want = new Set(keep), files = [];
  for (const dir of logDirs(cwd)) {
    let names = [];
    try { names = await fs.promises.readdir(dir); } catch {}
    for (const n of names) {
      const sid = n.slice(0, -6);
      if (!n.endsWith('.jsonl') || !SID_RE.test(sid)) continue;
      try { files.push({ sid, f: path.join(dir, n), at: (await fs.promises.stat(path.join(dir, n))).mtimeMs }); } catch {}
    }
  }
  files.sort((a, b) => b.at - a.at);
  const out = [];
  for (let i = 0; i < files.length; i++) {
    const x = files[i];
    if (i >= limit && !want.has(x.sid)) continue;
    let t = titleMemo.get(x.f);
    if (!t || t.m !== x.at) {
      const named = await tailTitle(x.f);
      t = { m: x.at, title: named || (await firstAsk(x.f)) || '', named: !!named };
      titleMemo.set(x.f, t);
    }
    out.push({ ...x, title: t.title, named: t.named });
  }
  return out;
}
// 터미널(어디든, 채팅 claude 빼고)에서 열려 있는 대화: ~/.claude/sessions/<pid>.json
const SESS_DIR = () => process.env.GARDEN_CLAUDE_SESSIONS || path.join(os.homedir(), '.claude', 'sessions'); // 시험: 임시 폴더
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function termSids() {
  const out = new Set();
  let files = [];
  try { files = fs.readdirSync(SESS_DIR()).filter((f) => /^\d+\.json$/.test(f)); } catch {}
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(SESS_DIR(), f), 'utf8')); } catch { continue; }
    if (j?.sessionId && j.entrypoint !== 'sdk-cli' && !j.parkedJobId && pidAlive(j.pid)) out.add(j.sessionId); // 백그라운드로 보낸 창은 그 대화를 들고 있지 않다(백그라운드 세션 파일이 따로 있다)
  }
  return out;
}
// 터미널 창의 claude가 대화를 백그라운드(claude agents)로 보냈으면(창 세션 파일의 parkedJobId) 그 대화를 이어 가는 백그라운드 세션.
// 창 파일의 sessionId는 보내기 전 대화라 더 늘지 않고, 대화는 jobId가 같은 백그라운드 세션이 새 ID로 이어 간다(Claude Code 2.1.332도
// parkedJobId → jobId로 찾는다). 2026-12-01: '채팅으로 옮기기'가 창 파일의 옛 ID를 집어 갈라지기 전 사본을 채팅에 열었다
// → { sid, status, pid } 또는 null(그 백그라운드 세션이 끝남)
function parkedConv(jobId) {
  if (!jobId) return null;
  let files = [];
  try { files = fs.readdirSync(SESS_DIR()).filter((f) => /^\d+\.json$/.test(f)); } catch {}
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(SESS_DIR(), f), 'utf8')); } catch { continue; }
    if (j?.jobId === jobId && j.sessionId && !j.parkedJobId && pidAlive(j.pid)) return { sid: j.sessionId, status: j.status || 'idle', pid: j.pid };
  }
  return null;
}
const JOB_RE = /^[\w-]{1,64}$/; // claude stop <id>에 넘기는 값(셸 명령에 들어간다)

// 플랜 사용량(/usage 원문, 영어 고정 문구) → 한도별 줄. 맥 상단 바(renderer loadUsage)와 같은 규칙, 폰 첫 화면용(문이 쓴다)
// '% used'와 'resets' 사이의 항목('2h 59m of 5h' 등, 2.1.34x에서 생김)은 건너뛴다(2026-12-20: 5시간 한도의 초기화 시각을 못 읽었다)
const USAGE_RE = /^Current (session|week)(?: \(([^)]+)\))?: (\d+)% used(?: · (?!resets )[^·\n]*[^·\s])*(?: · resets ([^(\n]+)(?:\(([^)\n]+)\))?)?/gm;
const MONTHS = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
function koReset(s) {
  const m = s.match(/(\w{3}) (\d+) at (\d+)(?::(\d+))?\s*(am|pm)/i);
  if (!m || !MONTHS[m[1]]) return s;
  const h = (+m[3] % 12) + (m[5].toLowerCase() === 'pm' ? 12 : 0);
  return `${MONTHS[m[1]]}월 ${m[2]}일 ${String(h).padStart(2, '0')}:${m[4] || '00'}`;
}
const usageRows = (text) => [...String(text || '').matchAll(USAGE_RE)].map((r) => ({ kind: r[1], sub: r[2] || '', pct: +r[3], reset: r[4] ? koReset(r[4].trim()) : '' }));
// /context 결과(`**Model:** claude-opus-5-5` · `**Tokens:** 32.4k / 400k (8%)`)에서 모델과 컨텍스트 % 분모(자동 요약 창)를 꺼낸다.
// 폰 채팅의 컨텍스트 %(맥 화면은 chat-core를 못 불러와 parseContext를 따로 둔다)
const tokNum = (t) => parseFloat(t) * ({ k: 1e3, m: 1e6 }[t.slice(-1).toLowerCase()] || 1);
function contextWin(text) {
  const t = String(text || ''), tok = t.match(/\*\*Tokens:\*\*\s*([\d.]+[km]?)\s*\/\s*([\d.]+[km]?)/i), m = t.match(/\*\*Model:\*\*\s*(\S+)/);
  const win = tok ? Math.round(tokNum(tok[2])) : 0;
  return win > 0 ? { model: m ? m[1].replace(/\[.*\]$/, '') : null, win } : null;
}

// 답 속 그림의 경로가 틀렸을 때(예: 문서 초안이라 나중 자리 기준 'assets/x.svg'로 적고 실제 파일은 /tmp에 만든 경우) 같은 이름의 실제 파일을 찾는다:
// 1) 그 대화 기록에 나온 절대 경로 중 있는 것(나중 것 우선) 2) 시스템 폴더 안(깊이 6, node_modules·.git 제외)
// 맥 채팅(main.js, 결과를 1분 기억)과 폰 채팅의 답 그림(문)이 함께 쓴다. 기록은 이름을 indexOf로 찾아 앞쪽만 본다
// (전에는 기록 전체에 정규식을 돌려 18MB 기록에서 20초 동안 메인 프로세스가 멈췄다: 앱 전체 먹통, 2026-10-31)
const IMG_DELIM = new Set(['"', "'", '\n', '<', '>', '|', '*', '\\']);
function pathsInLog(text, name) {
  const out = [], word = /[\w.-]/;
  for (let i = text.indexOf('/' + name); i >= 0; i = text.indexOf('/' + name, i + 1)) {
    if (word.test(text[i + 1 + name.length] || '')) continue;
    let j = i;
    while (j > 0 && i - j < 1024 && !IMG_DELIM.has(text[j - 1])) j--;
    out.push(text.slice(j, i + 1 + name.length));
  }
  return out;
}
async function findImage(sessionId, cwd, name) {
  const ok = (p) => fs.promises.stat(p).then((x) => x.isFile(), () => false);
  const file = sessionFile(sessionId);
  if (file) {
    try {
      const hits = pathsInLog(logTail(file, 64 << 20).text, name); // 최근 64MB만: 기록이 수백 MB면 통째로 글로 못 읽는다
      for (const h of [...new Set(hits)].reverse()) for (let i = h.indexOf('/'); i >= 0; i = h.indexOf('/', i + 1)) if (await ok(h.slice(i))) return path.normalize(h.slice(i));
    } catch {}
  }
  if (!cwd) return null;
  const queue = [[cwd, 0]];
  for (let seen = 0; queue.length && seen < 4000; seen++) {
    const [dir, depth] = queue.shift();
    let list = [];
    try { list = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const d of list) {
      if (d.isFile() && d.name === name) return path.join(dir, d.name);
      if (d.isDirectory() && depth < 6 && !['node_modules', '.git'].includes(d.name) && !d.name.startsWith('.')) queue.push([path.join(dir, d.name), depth + 1]);
    }
  }
  return null;
}

// 그림 파일인지 앞 바이트로 본다(이름만 .png인 다른 파일을 폰에 주지 않게). SVG는 글이라 <svg가 있어야 한다
const IMG_EXT = /\.(png|jpe?g|gif|webp|svg)$/i;
function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  const head = buf.toString('utf8', 0, Math.min(buf.length, 2048)).replace(/^﻿/, '').trimStart();
  return /^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head) ? 'image/svg+xml' : null;
}
// 대화 기록에 적힌 내 메시지의 n번째 그림(폰은 기록을 그림 없이 받고 말풍선의 그림만 따로 부른다).
// 기록 전체를 JSON으로 읽지 않고 그 uuid가 있는 줄만 꺼낸다(기록이 수십 MB일 수 있다)
// 한 대화의 그림 여러 장을 연달아 부르므로 읽은 기록을 잠깐(20초, 크기·시각이 같을 때) 둔다
let logHold = null;
function logImage(sessionId, uuid, n) {
  const file = sessionFile(sessionId);
  if (!file || !/^[0-9a-f-]{36}$/.test(uuid || '')) return null;
  let text, st;
  try { st = fs.statSync(file); } catch { return null; }
  if (logHold?.file === file && logHold.mtime === st.mtimeMs && logHold.size === st.size) text = logHold.text;
  else {
    try { text = logTail(file, LOG_MAX).text; } catch { return null; } // 폰이 받는 기록(historyOf)도 끝부분뿐이다
    clearTimeout(logHold?.timer);
    logHold = { file, mtime: st.mtimeMs, size: st.size, text, timer: setTimeout(() => { logHold = null; }, 20000) };
    logHold.timer.unref?.();
  }
  for (let i = text.indexOf(`"uuid":"${uuid}"`); i >= 0; i = text.indexOf(`"uuid":"${uuid}"`, i + 1)) {
    const a = text.lastIndexOf('\n', i) + 1, b = text.indexOf('\n', i);
    let o;
    try { o = JSON.parse(text.slice(a, b < 0 ? undefined : b)); } catch { continue; }
    if (o.uuid !== uuid || o.type !== 'user' || !Array.isArray(o.message?.content)) continue;
    const img = o.message.content.filter((x) => x.type === 'image' && x.source?.type === 'base64' && x.source.data)[n];
    return img ? { type: img.source.media_type, data: Buffer.from(img.source.data, 'base64') } : null;
  }
  return null;
}

// 기록 줄 묶음(기록 파일에 새로 붙은 부분)에 사람이 보낸 말이 있는가: 같은 대화를 다른 곳(터미널 등)에서 이어 갔는지 볼 때(맥 main `chat:stale`).
// 파일이 바뀐 것만으로는 알 수 없다: Claude Code는 차례 밖에서도 기록에 줄을 적는다(백그라운드 서브 에이전트가 도는 동안
// data-flow-records·api-request-route 등, 2.1.33x). 도구 결과·작업 알림·서브 에이전트 보고·메타 줄은 사람 말이 아니다
function humanIn(text) {
  return String(text).split('\n').some((l) => {
    if (!l.includes('"type":"user"')) return false;
    let o;
    try { o = JSON.parse(l); } catch { return false; } // 처음 줄은 중간부터 읽혔을 수 있다
    const c = o.message?.content;
    return o.type === 'user' && !o.isMeta && !o.isSidechain && !o.isCompactSummary && !harnessTurn(o) && !(Array.isArray(c) && c.length && c.every((b) => b?.type === 'tool_result'));
  });
}

module.exports = { LOG_MAX, CHAT_PERMS, CHAT_EFFORTS, SID_RE, AGENT_TOOLS, chatCommand, stripTags, sessionFile, cleanupDays, tailTitle, historyOf, recentConvs, termSids, parkedConv, JOB_RE, agentOut, taskNote, taskSt, handbackOf, noteReport, harnessTurn, humanIn, resumeInput, usageRows, contextWin, findImage, sniffImage, logImage, IMG_EXT };
