import { ORIGIN, json, readSession } from './_lib.mjs';

// 상단 "새로고침" 버튼. GitHub의 Dashboard Publish 작업을 배포 켬, 슬랙 끔으로 실행한다.
// POST: 실행 요청 / GET ?after=번호: 그 뒤에 시작된 실행의 상태
const API = 'https://api.github.com/repos/LIKELION-MKTDiv/marketing-asset/actions/workflows/dashboard_publish.yml';
const DAILY_MAX = 60; // 최근 24시간 실행 상한 (Vercel 하루 배포 한도와 조회 비용 보호)
const WAITING = ['queued', 'pending', 'waiting', 'requested'];

const gh = (path, init = {}) => fetch(API + path, {
  ...init, signal: AbortSignal.timeout(8000),
  headers: { authorization: 'Bearer ' + process.env.DASHBOARD_REFRESH_TOKEN, accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28', 'user-agent': 'likelion-mkt-dashboard', 'content-type': 'application/json' },
});
class GhError extends Error { constructor(status) { super('GitHub ' + status); this.status = status; } }
async function recentRuns() {
  const since = new Date(Date.now() - 24 * 3600e3).toISOString().slice(0, 19) + 'Z';
  const r = await gh('/runs?per_page=20&created=' + encodeURIComponent('>=' + since));
  if (!r.ok) throw new GhError(r.status);
  const j = await r.json();
  return { total: j.total_count, runs: j.workflow_runs.map((x) => ({ id: x.id, status: x.status, conclusion: x.conclusion })) };
}

export default async function handler(req, res) {
  try {
    const s = readSession(req);
    if (!s) return json(res, 401, { error: 'login' });
    if (!process.env.DASHBOARD_REFRESH_TOKEN) return json(res, 503, { error: 'token' });

    if (req.method === 'GET') {
      const after = Number(new URL(req.url, ORIGIN).searchParams.get('after'));
      if (!Number.isSafeInteger(after) || after < 0) return json(res, 400, { error: 'after' });
      const runs = (await recentRuns()).runs.filter((x) => x.id > after);
      const state = runs.some((x) => x.conclusion === 'success') ? 'done'
        : !runs.length ? 'waiting' : runs.some((x) => x.status !== 'completed') ? 'running' : 'failed';
      return json(res, 200, { state });
    }

    if (req.method !== 'POST') return json(res, 405, { error: 'method' });
    if (req.headers.origin !== ORIGIN) return json(res, 403, { error: 'origin' });
    const { total, runs } = await recentRuns();
    // 아직 시작하지 않은 실행은 지금 시트를 읽게 되므로 같이 기다린다. 이미 도는 실행은 수정 전 시트를 읽었을 수 있어 새로 요청한다
    const queued = runs.find((x) => WAITING.includes(x.status));
    if (queued) return json(res, 202, { after: queued.id - 1 });
    if (total >= DAILY_MAX) return json(res, 429, { error: 'limit' });
    const r = await gh('/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main', inputs: { deploy: 'true', notify: 'false' } }) });
    if (!r.ok) throw new GhError(r.status);
    console.log('새로고침 요청: ' + s.e);
    return json(res, 202, { after: runs.reduce((m, x) => Math.max(m, x.id), 0) });
  } catch (e) {
    console.error('새로고침 실패:', e.message);
    return json(res, 502, { error: e.status === 401 || e.status === 403 || e.status === 404 ? 'token' : 'server' });
  }
}
