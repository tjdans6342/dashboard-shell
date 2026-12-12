// 대화 기록 읽기: ~/.claude/projects/<cwd 슬러그>/*.jsonl을 "요청 하나 = 한 줄"로 줄인다. 작업 로그(main claude:log)와 작업 정리(tasks.js)가 함께 쓴다
const fs = require('fs');
const os = require('os');
const path = require('path');

// 작업 로그: 그 폴더의 대화 기록들을 "요청 하나 = 한 줄"(요청 → 마지막 답 첫 줄 · 걸린 시간)로 묶는다.
// 기록 폴더 이름은 cwd의 영문·숫자 말고는 모두 '-'(Claude Code 규칙). 큰 기록은 끝부분만 읽는다
const LOG_TAIL = 3 * 1024 * 1024;
const logSlug = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
// 사람이 친 글이 아닌 사용자 차례: Claude Code가 넣는 서브 에이전트 보고('Another Claude session sent a message', origin peer)·
// 작업 알림(<task-notification>)·coordinator 등. 기록의 사람 글은 origin.kind = 'human', 실시간 출력에는 origin이 없다
const harnessTurn = (o) => !!o?.isSynthetic || (!!o?.origin?.kind && o.origin.kind !== 'human');
const oneLine = (s, n = 120) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
function logAsk(c) {
  let t = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join(' ') : '';
  const img = Array.isArray(c) && c.some((x) => x.type === 'image');
  const cmd = t.match(/<command-name>([^<]+)<\/command-name>/);
  if (cmd) return cmd[1].trim();
  t = t.replace(/<pasted_content[\s\S]*?(<\/pasted_content>|$)/g, ' [붙여 넣은 글] ').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').replace(/\[Image #\d+\]/g, ' [그림] ');
  if (/^\s*</.test(t)) return ''; // 명령 출력·안내 등
  t = oneLine(t);
  return t || (img ? '[그림]' : '');
}
function logReply(t) {
  for (const l of String(t || '').split('\n')) {
    const s = l.replace(/^[\s#>*\-|]+/, '').replace(/\*\*|`/g, '').trim();
    if (s && !/^[-|: ]+$/.test(s)) return oneLine(s);
  }
  return '';
}
function logTool(x) {
  const n = x.name || '', i = x.input || {};
  if (['Edit', 'Write', 'Read', 'MultiEdit', 'NotebookEdit'].includes(n)) return `${n} ${path.basename(i.file_path || i.notebook_path || '')}`;
  if (n === 'Bash') return oneLine(i.description || i.command, 50);
  if (n === 'Grep' || n === 'Glob') return `${n} ${oneLine(i.pattern, 30)}`;
  if (n === 'Agent' || n === 'Task') return `에이전트 · ${oneLine(i.description, 40)}`;
  if (n === 'Skill') return `스킬 · ${i.skill || ''}`;
  const m = n.match(/^mcp__(.+?)__(.+)$/);
  if (m) return `${m[1].replace(/^claude_ai_|^claude-in-/, '')} · ${m[2].replace(/^browser_/, '').replace(/_/g, ' ')}`;
  return n;
}
// 기록 파일의 끝 max바이트를 글로(앞을 잘랐으면 첫 줄 조각은 버린다). 기록은 그림·도구 결과로 수백 MB가 되기도 해서
// 통째로 글로 읽으면 V8 글자 수 한도(약 512MB)를 넘어 실패한다(2026-12-13: 545MB 대화가 맥 채팅에서 통째로 안 보였다)
function logTail(file, max) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, start = Math.max(0, size - max), buf = Buffer.alloc(size - start);
    for (let n = 0, r; n < buf.length; n += r) if (!(r = fs.readSync(fd, buf, n, buf.length - n, start + n))) break;
    return { text: buf.toString('utf8', start ? buf.indexOf(10) + 1 : 0), cut: start > 0 };
  } finally { fs.closeSync(fd); }
}
// 세션 하나: { sid, title(/rename), turns(오래된 것부터) }
function logSession(file, since) {
  const sid = path.basename(file, '.jsonl');
  let txt = '';
  try { txt = logTail(file, LOG_TAIL).text; } catch { return null; }
  const turns = [];
  let cur = null, title = '';
  for (const line of txt.split('\n')) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'custom-title' && o.customTitle) { title = o.customTitle; continue; }
    if (o.isSidechain || o.isMeta || o.isCompactSummary || harnessTurn(o)) continue;
    const t = Date.parse(o.timestamp) || 0;
    if (o.type === 'user') {
      const c = o.message?.content;
      if (Array.isArray(c) && c.some((x) => x.type === 'tool_result')) continue;
      const ask = logAsk(c);
      if (!ask || o.isReplay) continue;
      if (/^\[Request interrupted/.test(ask)) { if (cur && !cur.reply) cur.reply = '(중단함)'; continue; } // 중단은 앞 요청에 붙인다
      cur = { sid, at: t, end: t, ask, reply: '', tool: '', tools: 0 };
      turns.push(cur);
    } else if (o.type === 'assistant' && cur && o.message?.model !== '<synthetic>') {
      for (const x of o.message?.content || []) {
        if (x.type === 'tool_use') { cur.tools++; cur.tool = logTool(x); }
        else if (x.type === 'text' && x.text.trim()) cur.reply = logReply(x.text);
      }
      cur.end = t;
    }
  }
  const kept = turns.filter((x) => x.at >= since);
  return kept.length ? { sid, title, turns: kept } : null;
}
// 그 시스템의 기록 폴더들: 그 폴더 + 하위 폴더에서 켠 세션(이름이 slug-로 시작하는 폴더 중 기록의 cwd가 정말 그 아래인 것)
function logDirs(cwd) {
  const base = process.env.GARDEN_CLAUDE_PROJECTS || path.join(os.homedir(), '.claude', 'projects'), slug = logSlug(cwd), out = []; // 시험: 임시 폴더
  let names = [];
  try { names = fs.readdirSync(base); } catch { return out; }
  for (const n of names) {
    if (n === slug) { out.push(path.join(base, n)); continue; }
    if (!n.startsWith(slug + '-')) continue;
    try {
      const d = path.join(base, n), f = fs.readdirSync(d).find((x) => x.endsWith('.jsonl'));
      let head = ''; // 첫 cwd만 보면 되므로 앞 64KB만(기록 전체를 읽지 않는다)
      if (f) { const fd = fs.openSync(path.join(d, f), 'r'); try { const b = Buffer.alloc(65536); head = b.toString('utf8', 0, fs.readSync(fd, b, 0, b.length, 0)); } finally { fs.closeSync(fd); } }
      const m = head && head.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
      const c = m && JSON.parse(`"${m[1]}"`);
      if (c && c.startsWith(cwd + '/')) out.push(d);
    } catch {}
  }
  return out;
}
// cwds의 since 이후 작업 로그: 폴더마다 세션 목록(최근 것부터, 최대 limit개). 세션의 turns는 오래된 것부터
function readLog(cwds, since = 0, limit = 10) {
  const out = {};
  for (const cwd of cwds || []) {
    const files = [];
    for (const dir of logDirs(cwd)) {
      try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl')) { const p = path.join(dir, f), m = fs.statSync(p).mtimeMs; if (m >= since) files.push({ p, m }); } } catch {}
    }
    out[cwd] = files.sort((a, b) => b.m - a.m).slice(0, limit).map((x) => logSession(x.p, since)).filter(Boolean)
      .sort((a, b) => b.turns[b.turns.length - 1].at - a.turns[a.turns.length - 1].at);
  }
  return out;
}

module.exports = { readLog, logSession, logDirs, logTail, oneLine, logAsk, harnessTurn };
