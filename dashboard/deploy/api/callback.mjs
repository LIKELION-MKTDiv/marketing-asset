import { LOGIN, cookie, go, makeSession, same, setCookie, verifyIdToken } from './_lib.mjs';

export default async function handler(req, res) {
  const clear = setCookie(LOGIN, '', 'None', 0);
  try {
    if (req.method !== 'POST') return go(res, '/');
    const [state, nonce] = cookie(req, LOGIN).split('.');
    const b = req.body || {};
    if (!state || !nonce || !b.state || !same(b.state, state)) return go(res, '/?login=expired', clear);
    if (b.error || !b.id_token) return go(res, '/?login=failed', clear);
    const u = await verifyIdToken(b.id_token, nonce);
    if (!u.allowed) return go(res, '/?login=denied', clear);
    return go(res, '/', [clear, makeSession(u.email)]);
  } catch (e) {
    console.error('로그인 실패:', e.message);
    return go(res, '/?login=failed', clear);
  }
}
