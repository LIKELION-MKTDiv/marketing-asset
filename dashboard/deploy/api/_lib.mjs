// likelion.net Google 로그인 공통 코드. 파일 이름이 _로 시작해서 주소로는 열리지 않는다.
import crypto from 'node:crypto';

export const ORIGIN = 'https://likelion-mkt-dashboard.vercel.app';
export const CLIENT_ID = '169782188278-vq12bmhjfubeqoj2r7e0mvkiqguu4bup.apps.googleusercontent.com'; // 공개값 (비밀 아님)
export const DOMAIN = 'likelion.net';
const ITERATIONS = 300000; // build_snapshot.mjs의 CFG.iterations와 같아야 한다
const SESSION_HOURS = 12;
export const SESSION = '__Host-dash_session';
export const LOGIN = '__Host-dash_login';

const secret = () => { const p = process.env.DASHBOARD_PASSWORD; if (!p) throw new Error('DASHBOARD_PASSWORD 없음'); return p; };
const sign = (body) => crypto.createHmac('sha256', secret()).update('dashboard-session-v1|' + body).digest('base64url');
export const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
export const random = () => crypto.randomBytes(24).toString('base64url');

export function cookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
export const setCookie = (name, value, sameSite, maxAge) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=${maxAge}`;
export function go(res, location, cookies) {
  res.setHeader('Cache-Control', 'no-store');
  if (cookies) res.setHeader('Set-Cookie', cookies);
  res.statusCode = 303; res.setHeader('Location', location); res.end();
}
export function json(res, status, body) {
  res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = status; res.end(JSON.stringify(body));
}

export function makeSession(email) {
  const body = Buffer.from(JSON.stringify({ e: email, x: Date.now() + SESSION_HOURS * 3600e3 })).toString('base64url');
  return setCookie(SESSION, body + '.' + sign(body), 'Lax', SESSION_HOURS * 3600);
}
export function readSession(req) {
  const [body, sig] = cookie(req, SESSION).split('.');
  if (!body || !sig || !same(sig, sign(body))) return null;
  try { const s = JSON.parse(Buffer.from(body, 'base64url').toString()); return s.x > Date.now() ? s : null; } catch { return null; }
}

// Google이 서명한 ID 토큰만 통과시킨다
export async function verifyIdToken(token, nonce) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('토큰 형식');
  const [head, c] = parts.slice(0, 2).map((p) => JSON.parse(Buffer.from(p, 'base64url').toString()));
  if (head.alg !== 'RS256') throw new Error('서명 방식');
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw new Error('Google 공개키 조회 ' + r.status);
  const jwk = (await r.json()).keys.find((k) => k.kid === head.kid);
  if (!jwk) throw new Error('공개키 없음');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('서명 불일치');
  if (!['https://accounts.google.com', 'accounts.google.com'].includes(c.iss)) throw new Error('발급자');
  if (c.aud !== CLIENT_ID) throw new Error('대상 앱');
  if (!(c.exp * 1000 > Date.now())) throw new Error('만료');
  if (!c.nonce || !same(c.nonce, nonce)) throw new Error('nonce');
  const email = String(c.email || '').toLowerCase();
  // 회사 Workspace 계정(hd)이면서 이메일 도메인도 같아야 한다
  return { email, allowed: c.hd === DOMAIN && c.email_verified === true && email.endsWith('@' + DOMAIN) };
}

// 배포된 데이터 파일(salt별)의 키만 만든다. 암호 자체는 밖으로 나가지 않는다.
export const fileKey = (salt) => new Promise((ok, no) => {
  crypto.pbkdf2(secret(), salt, ITERATIONS, 32, 'sha256', (e, k) => (e ? no(e) : ok(k.toString('base64'))));
});
