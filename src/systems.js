// 대상 시스템 목록 (임시 하드코딩)
// MVP 5단계에서 루트 폴더 자동 탐색 + 설정 저장으로 대체한다.
const os = require('os');
const path = require('path');

const BASE = path.join(os.homedir(), 'Library/CloudStorage/OneDrive-개인/# JSM');

const SYSTEMS = [
  { id: 'cashflow', name: '가계부', root: 'My System', dir: 'cashflow-system', entry: 'cashflow.html' },
  { id: 'selfcare', name: '셀프케어', root: 'My System', dir: 'self-care-system', server: 4747 },
  { id: 'vocal', name: '보컬 로그', root: 'My System', dir: 'vocal-log-system', server: 4757 },
  { id: 'compass', name: '라이프 컴퍼스', root: 'My System', dir: 'life-compass-system', entry: 'life-compass.html' },
  { id: 'insight', name: '퍼스널 인사이트', root: 'My System', dir: 'personal-insight-system', entry: 'dashboard.html' },
  { id: 'explore', name: '자기 탐색', root: 'My System', dir: 'self-exploration-system', entry: 'self-exploration.html' },
  { id: 'social', name: '소셜 씽킹', root: 'My System', dir: 'social-thinking-system', entry: 'social-thinking.html' },
  { id: 'book', name: '북 인사이트', root: 'My System', dir: 'book-insight-system', entry: 'mockup.html' },
  { id: 'career', name: '커리어 매니저', root: 'My System', dir: 'career-manager-system', termOnly: true },
  { id: 'ctos', name: '코딩테스트 OS', root: 'Career/Projects', dir: 'coding-test-educator-business-OS', entry: 'dashboard.html' },
  { id: 'study', name: '스터디 자료', root: 'Career/Projects', dir: 'study-materials-system', entry: 'dashboard/index.html' },
];

module.exports = SYSTEMS.map((s) => {
  const cwd = path.join(BASE, s.root, s.dir);
  return { ...s, cwd, file: s.entry ? path.join(cwd, s.entry) : null };
});
