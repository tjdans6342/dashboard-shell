// {{NAME}}의 API. 저장하면 다음 요청부터 바로 적용된다 (서버를 다시 켜지 않아도 된다).
// 주소는 /api/ 로 시작한다. 돌려준 값이 JSON 응답이 되고, undefined를 돌려주면 404다.
// load(이름, 기본값) · save(값, 이름): data/<이름>.json 읽기·쓰기. 이름을 생략하면 data/data.json

export async function handle({ method, path, body, load, save }) {
  if (path === '/api/data') {
    if (method === 'GET') return load();
    if (method === 'PUT') {
      await save(body ?? {});
      return { ok: true };
    }
  }
  return undefined;
}
