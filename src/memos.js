// 메모(시스템마다 하나): 맥 앱(main.js, 상단 바 연필 버튼)과 Garden Gate의 문(agent.js, 폰 ⋯ '메모')이 함께 쓴다.
// 시스템 폴더는 건드리지 않고 설정 폴더(OneDrive)의 memos/<시스템 id = 폴더 이름>.md에 둔다(공통 규격을 고치지 않으려고, 사용자 결정).
// 2026-11-08 설정 사고처럼 OneDrive가 잠시 파일을 못 보이면 빈 메모로 덮지 않게: 사본(userData/memos/<id>.md)이 있는데
// 파일이 없으면 잠깐 다시 시도하고 사본으로 되살린다. 이번 실행에서 읽지 못한 메모는 쓰지 않는다(프로세스마다 따로 센다)
'use strict';
const fs = require('fs');
const path = require('path');

/** @param {{ dir: () => string, backupDir: string, valid: (id: string) => boolean }} o */
function createMemos({ dir, backupDir, valid }) {
  const file = (id) => path.join(dir(), id + '.md');
  const backup = (id) => path.join(backupDir, id + '.md');
  const ok = new Set(); // 이번 실행에서 제대로 읽은 시스템 (그것만 쓴다)
  const isId = (id) => typeof id === 'string' && path.basename(id) === id && !id.startsWith('.') && valid(id);
  function keep(id, text) {
    try { const b = backup(id); fs.mkdirSync(path.dirname(b), { recursive: true }); fs.writeFileSync(b + '.tmp', text); fs.renameSync(b + '.tmp', b); } catch {}
  }
  async function get(id) {
    if (!isId(id)) return { error: 'unknown system' };
    const f = file(id), saved = await fs.promises.readFile(backup(id), 'utf8').catch(() => null);
    let err;
    for (let i = 0; i < 6; i++) {
      try {
        const text = await fs.promises.readFile(f, 'utf8');
        ok.add(id);
        if (text !== saved) keep(id, text);
        return { text, file: f, exists: true };
      } catch (e) {
        err = e;
        if (e.code === 'ENOENT' && saved == null) break; // 사본도 없으면 처음 쓰는 것
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    if (saved != null) { ok.add(id); return { text: saved, file: f }; }
    if (err.code !== 'ENOENT') { ok.delete(id); return { error: err.message, file: f }; }
    ok.add(id);
    return { text: '', file: f };
  }
  function write(id, text) {
    if (!isId(id) || !ok.has(id) || typeof text !== 'string') return false;
    try {
      const f = file(id);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f + '.tmp', text);
      fs.renameSync(f + '.tmp', f);
      keep(id, text);
      return true;
    } catch { return false; }
  }
  // 메모가 있는 시스템들. 빈 칸·줄바꿈만 있으면 없는 것으로
  async function list() {
    const names = await fs.promises.readdir(dir()).catch(() => []);
    const out = [];
    for (const n of names) {
      if (!n.endsWith('.md') || n.startsWith('.')) continue;
      const t = await fs.promises.readFile(path.join(dir(), n), 'utf8').catch(() => '');
      if (t.trim()) out.push(n.slice(0, -3));
    }
    return out;
  }
  return { get, write, list };
}

module.exports = { createMemos };
