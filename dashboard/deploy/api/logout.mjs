import { SESSION, json, setCookie } from './_lib.mjs';

export default function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'method' });
  res.setHeader('Set-Cookie', setCookie(SESSION, '', 'Lax', 0));
  return json(res, 200, { ok: true });
}
