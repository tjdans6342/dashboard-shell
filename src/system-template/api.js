// {{NAME}}의 API. 저장하면 다음 요청부터 바로 적용된다 (이 파일만. 나눈 파일은 CLAUDE.md 참고).
// 주소는 /api/ 로 시작한다. 돌려준 값이 JSON 응답이 되고, undefined를 돌려주면 404다. JSON이 아닌 응답은 new Response(...)를 돌려준다.
//
// load(이름, 기본값)         data/<이름>.json 읽기. 이름을 생략하면 data/data.json
// update(이름, 기본값, fn)   읽어서 고치고 저장하기. 있는 데이터를 바꿀 때는 이것을 쓴다 (동시에 와도 유실되지 않는다)
// save(값, 이름)             통째로 덮어쓰기. 빈 값으로 덮지 않게 먼저 검사한다
// remove(이름)               데이터 파일 지우기
// fail(상태 코드, 메시지)     throw fail(400, '이름이 없어요') → 그 상태 코드와 { error: 메시지 } 응답
// body = JSON으로 읽은 본문, raw = 원본 Buffer (파일 올리기 등), query = URLSearchParams

export async function handle({ method, path, body, load, update, fail }) {
  if (path === '/api/data') {
    if (method === 'GET') return load();
    if (method === 'PATCH') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, '저장할 값이 없어요');
      return update('data', {}, (data) => ({ ...data, ...body }));
    }
  }
  return undefined;
}
