import { CLIENT_ID, DOMAIN, LOGIN, ORIGIN, go, random, setCookie } from './_lib.mjs';

export default function handler(req, res) {
  const state = random(), nonce = random();
  const q = new URLSearchParams({
    client_id: CLIENT_ID, redirect_uri: ORIGIN + '/api/callback', response_type: 'id_token', response_mode: 'form_post',
    scope: 'openid email', hd: DOMAIN, prompt: 'select_account', state, nonce,
  });
  // Google이 결과를 POST로 돌려주므로 이 쿠키만 SameSite=None (10분)
  go(res, 'https://accounts.google.com/o/oauth2/v2/auth?' + q, setCookie(LOGIN, state + '.' + nonce, 'None', 600));
}
