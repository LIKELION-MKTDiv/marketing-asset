import { fileKey, json, readSession } from './_lib.mjs';

// GET: 로그인 여부 확인 / POST {salt}: 그 데이터 파일의 키
export default async function handler(req, res) {
  try {
    const s = readSession(req);
    if (!s) return json(res, 401, { error: 'login' });
    if (req.method === 'GET') return json(res, 200, { email: s.e });
    if (req.method !== 'POST') return json(res, 405, { error: 'method' });
    const salt = Buffer.from(String((req.body || {}).salt || ''), 'base64');
    if (salt.length !== 16) return json(res, 400, { error: 'salt' });
    return json(res, 200, { key: await fileKey(salt) });
  } catch (e) {
    console.error('키 발급 실패:', e.message);
    return json(res, 500, { error: 'server' });
  }
}
