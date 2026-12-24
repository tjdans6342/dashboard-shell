// 예정 알림 시험: node scripts/test-alarms.js
// 가짜 시스템 폴더에 alarms.json을 두고 Gate의 알림 시계(src/remote/alarms.js)를 가짜 시계로 돌린다:
// 시각에 한 번만, 시각 바꾸기(미루기), 시각 전에 빼면 취소, 시각이 지난 뒤 빼면 보냄, 잠든 사이 지난 것(늦게·원래 시각), 파일이 잠깐 안 보임,
// 깨진 파일, 목록 50개·24시간 20개, 다시 켜도 다시 보내지 않음, 항목 검사, 설정 창 정보
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAlarms, clean } = require('../src/remote/alarms');

const fails = [];
let passed = 0;
const check = (name, ok, info) => { if (ok) passed++; else { fails.push(name); console.log(`✗ ${name}${info !== undefined ? '  ← ' + JSON.stringify(info).slice(0, 400) : ''}`); } };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'garden-alarms-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const mk = (id) => { const d = path.join(dir, id); fs.mkdirSync(d, { recursive: true }); return { id, name: id.toUpperCase() + ' 시스템', cwd: d, exists: true }; };
const A = mk('a'), B = mk('b');
const T0 = new Date(2026, 11, 26, 8, 0).getTime(); // 12/26 08:00(맥의 시각대)
let clock = T0;
const MIN = 60e3, HOUR = 3600e3;
// 목록을 쓰고 파일 시각을 가짜 시계로 맞춘다(Gate는 파일을 고친 시각으로 '시각이 지나 뺀 것'과 '취소'를 가른다)
const put = (s, data, at = clock) => {
  const f = path.join(s.cwd, 'alarms.json');
  fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data));
  fs.utimesSync(f, at / 1000, at / 1000);
};
const iso = (t) => { const d = new Date(t), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
let systems = [A, B];
const sent = [];
const stateFile = path.join(dir, 'state.json');
const make = () => createAlarms({ systems: () => systems, stateFile, now: () => clock, tickMs: 1e9, notify: (s, n) => sent.push({ sys: s.id, ...n }) });
const idsSent = () => sent.map((x) => x.tag);

// ---------- 항목 검사 ----------
const c = clean({ alarms: [
  { id: 'ok', at: '2026-12-26T09:00', title: '  회의   10분 전 ', body: '팀 회의', path: '#sched/3' },
  { id: 'num', at: T0 + HOUR, body: '숫자 시각' },
  { id: 'dateonly', at: '2026-12-26', title: '날짜만' },
  { at: '2026-12-26T09:00', title: 'id 없음' },
  { id: 'empty', at: '2026-12-26T09:00' },
  { id: 'ok', at: '2026-12-26T10:00', title: '같은 id' },
  { id: 'badpath', at: '2026-12-26T09:00', title: '경로', path: 'javascript:alert(1)' },
  'x', null,
] });
check('항목 검사: 시각까지 적은 글·숫자만, 날짜만·id 없음·내용 없음·같은 id 뺌', JSON.stringify(c.map((a) => a.id)) === '["ok","num","badpath"]', c);
check('항목 검사: 공백 정리·해시가 아닌 경로는 버림', c[0].title === '회의 10분 전' && c[0].path === '#sched/3' && c[2].path === '' && c[0].at === new Date(2026, 11, 26, 9, 0).getTime(), c);
check('목록만 있는 배열도 받음, 형식이 틀리면 null', clean([{ id: 'x', at: T0, body: 'y' }]).length === 1 && clean({ nope: 1 }) === null && clean('x') === null);

// ---------- 시각에 한 번만 ----------
let G = make();
put(A, { alarms: [{ id: 'm1', at: iso(T0 + 50 * MIN), title: '회의 10분 전', body: '09:00 팀 회의', path: '#sched' }] });
G.tick();
check('시각 전에는 안 보냄', sent.length === 0, sent);
clock = T0 + 50 * MIN;
G.tick();
check('시각이 되면 보냄(제목·내용·경로·tag=id)', sent.length === 1 && sent[0].sys === 'a' && sent[0].title === '회의 10분 전' && sent[0].body === '09:00 팀 회의' && sent[0].path === '#sched' && sent[0].tag === 'm1', sent);
clock += 30e3; G.tick(); put(A, { alarms: [{ id: 'm1', at: iso(T0 + 50 * MIN), title: '회의 10분 전', body: '09:00 팀 회의', path: '#sched' }] }); G.tick();
check('보낸 것은 목록에 남아 있어도·파일을 다시 써도 다시 안 보냄', sent.length === 1, sent.length);

// ---------- 미루기: 같은 id의 시각을 바꾸면 새 알림 ----------
put(A, { alarms: [{ id: 'm1', at: iso(T0 + 70 * MIN), title: '회의 10분 전(미룸)' }] });
G.tick();
clock = T0 + 70 * MIN; G.tick();
check('같은 id라도 시각을 바꾸면 그때 다시 보냄', sent.length === 2 && sent[1].title === '회의 10분 전(미룸)' && sent[1].body === '', sent[1]);
put(A, { alarms: [{ id: 'nt', at: iso(clock), body: '제목 없음' }] });
G.tick();
check('제목이 없으면 시스템 이름', sent[2]?.title === 'A 시스템' && sent[2].body === '제목 없음', sent[2]);

// ---------- 시각 전에 빼면 취소, 시각이 지난 뒤 빼면 보냄 ----------
put(A, { alarms: [{ id: 'c1', at: iso(clock + 20 * MIN), body: '취소될 것' }, { id: 'c2', at: iso(clock + 30 * MIN), body: '시각 지나 빠질 것' }] });
G.tick();
clock += 10 * MIN;
put(A, { alarms: [{ id: 'c2', at: iso(clock + 20 * MIN), body: '시각 지나 빠질 것' }] }); // c1을 시각 전에 뺌
G.tick();
// 맥이 잠듦: c2 시각(+20분)이 지나는 동안 tick이 없다. 깨어나자마자 시스템이 지난 c2를 빼고 다시 씀(파일 시각이 c2 시각 뒤)
clock += 40 * MIN;
put(A, { alarms: [] });
G.tick();
check('시각 전에 뺀 알림은 취소(안 보냄)', !idsSent().includes('c1'), idsSent());
check('시각이 지난 뒤(파일 시각 > 알림 시각) 빠진 알림은 못 보냈으면 보냄 · 늦으면 원래 시각', idsSent().includes('c2') && /· \d{2}:\d{2} 예정$/.test(sent.find((x) => x.tag === 'c2').body), sent.find((x) => x.tag === 'c2'));

// ---------- 잠든 사이 지난 것은 얼마나 늦었든 깨어나서 ----------
put(B, { alarms: [{ id: 'b1', at: iso(clock + HOUR), title: '약 먹기' }, { id: 'b2', at: iso(clock + 2 * HOUR), title: '기록하기', body: '오늘 기록' }, { id: 'b3', at: iso(clock + 40 * HOUR), title: '먼 훗날' }] });
G.tick();
const n0 = sent.length;
clock += 26 * HOUR; // 하루 넘게 잠듦(날짜가 바뀜)
G.tick();
const b2 = sent.find((x) => x.tag === 'b2');
check('잠든 사이 지난 알림 둘 다 깨어나서 보냄(먼 것은 아직)', sent.length - n0 === 2 && !idsSent().includes('b3'), sent.slice(n0));
check('하루 넘게 늦으면 날짜와 원래 시각을 붙임', /^오늘 기록 · \d{1,2}\/\d{1,2} \d{2}:\d{2} 예정$/.test(b2?.body || ''), b2);

// ---------- 파일이 잠깐 안 보임(OneDrive): 10분은 앞 목록, 그 뒤 비움 ----------
put(B, { alarms: [{ id: 'g1', at: iso(clock + 5 * MIN), title: '안 보여도 보냄' }, { id: 'g2', at: iso(clock + 30 * MIN), title: '없어진 뒤' }] });
G.tick();
fs.renameSync(path.join(B.cwd, 'alarms.json'), path.join(B.cwd, 'hide.json'));
clock += 6 * MIN; G.tick();
check('파일이 안 보여도 10분 안이면 앞 목록으로 보냄', idsSent().includes('g1'), idsSent());
clock += 5 * MIN; G.tick();
clock += 20 * MIN; G.tick();
check('10분 넘게 안 보이면 목록을 비움(그 뒤 알림 안 보냄)', !idsSent().includes('g2'), idsSent());
fs.renameSync(path.join(B.cwd, 'hide.json'), path.join(B.cwd, 'alarms.json'));
fs.utimesSync(path.join(B.cwd, 'alarms.json'), clock / 1000, clock / 1000);

// ---------- 깨진 파일: 앞 목록 그대로 ----------
put(A, { alarms: [{ id: 'k1', at: iso(clock + 5 * MIN), title: '깨져도 남음' }] });
G.tick();
put(A, '{"alarms":[{"id":');
G.tick();
clock += 5 * MIN; G.tick();
check('파일이 깨지면(쓰는 중 등) 앞 목록 그대로 보냄', idsSent().includes('k1'), idsSent());
check('깨진 파일은 설정 창 정보에 표시', G.info().find((x) => x.id === 'a')?.bad === 'format', G.info());

// ---------- 폭탄 막기 ----------
const many = Array.from({ length: 60 }, (_, i) => ({ id: 'p' + i, at: iso(clock + (i + 1) * MIN), body: '많음 ' + i }));
put(A, { alarms: many });
G.tick();
const ia = G.info().find((x) => x.id === 'a');
check('목록은 안 보낸 것 중 이른 50개까지(넘친 수 표시)', ia.n === 50 && ia.over === 10 && ia.next[0].body === '많음 0', [ia.n, ia.over]);
const s0 = sent.length;
clock += 3 * HOUR; G.tick();
const dayA = sent.slice(s0).filter((x) => x.sys === 'a').length;
check('24시간에 20개까지만 보냄(나머지는 보내지 않고 기록)', dayA <= 20 && dayA >= 15 && G.info().find((x) => x.id === 'a').recent.some((r) => r.limit), dayA);

// ---------- 다시 켜도 보낸 것은 다시 안 보냄, 꺼져 있던 사이 지난 것은 보냄 ----------
put(B, { alarms: [{ id: 'r1', at: iso(clock + 10 * MIN), title: '꺼진 사이' }] });
G.tick();
G.close();
const s1 = sent.length;
clock += 30 * MIN;
G = make();
G.tick();
check('Gate를 다시 켜면: 꺼져 있던 사이 지난 알림은 보내고, 보낸 것은 다시 안 보냄', sent.length - s1 === 1 && sent[s1].tag === 'r1', sent.slice(s1).map((x) => x.tag));
check('상태 파일은 나만(600)', (fs.statSync(stateFile).mode & 0o777) === 0o600);

// ---------- 폴더가 안 보이는 시스템은 건너뜀, 설정 창 정보 ----------
put(B, { alarms: [{ id: 'x1', at: iso(clock + MIN), title: '폴더 안 보임' }] });
G.tick();
systems = [A, { ...B, exists: false }];
clock += 2 * MIN; G.tick();
check('폴더가 안 보이는 시스템(exists false)은 건너뜀', !idsSent().includes('x1'));
systems = [A, B];
G.tick();
check('다시 보이면 보냄', idsSent().includes('x1'));
put(B, { alarms: [{ id: 'y1', at: iso(clock + 90 * MIN), title: '다음 것', body: '내용' }] });
G.tick();
const ib = G.info().find((x) => x.id === 'b');
check('설정 창 정보: 다음 알림·남은 수·최근 보낸 것', ib.n === 1 && ib.next[0].title === '다음 것' && ib.recent[0].id === 'x1' && ib.name === 'B 시스템', ib);
G.close();

console.log(`\n통과 ${passed} · 실패 ${fails.length}`);
process.exit(fails.length ? 1 : 0);
