// 2027 마케팅 대시보드 데이터 빌드 (Node 20+, 외부 패키지 없음)
//
// 흐름
//  1) 매체 데이터: 2026 운영 시트 [RAW] 매체 데이터 + BigQuery raw_media_api(시트에 없는 날짜만 보충)
//  2) 캠페인 매핑: 2027 입력 시트 Index_캠페인&클래스&매체 (인덱스에 없는 캠페인은 제외)
//  3) 과정 목록: 2027 입력 시트 Index_클래스별 목표 데이터 (인덱스 491행 이후 과정은 2027 과정)
//  4) 나머지 섹션(지원자, GA4 등)은 지금 배포된 data.enc.json을 복호화해서 그대로 유지
//  5) 암호화(DASHBOARD_PASSWORD) -> out/data.enc.json 생성
//  6) --deploy 이면 Vercel에 배포 (정적 파일은 dashboard 폴더 기준)
//
// 실행 예
//  node build_snapshot.mjs --csv <폴더> --base-plain <snapshot.json> --out <폴더>   (로컬 검증, 복호화/배포 없음)
//  node build_snapshot.mjs --out <폴더> [--deploy]                                   (GitHub Actions)
//
// 환경변수 (Actions에서만 필요)
//  BQ_SERVICE_ACCOUNT_JSON, DASHBOARD_PASSWORD, VERCEL_TOKEN

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const CFG = {
  gcpProject: 'ga4-bigquery-377201',
  bqLocation: 'asia-northeast3',
  opsSheetId: '1Nqsc6xvHu-V1u7jyAgPvS1il0jIs9LK6cGRs4f98Qro',
  inputSheetId: '1DvwPl1b5A7RlbSCa_XZzCdI_WJi5ybDBK3_3n6DYbWc',
  mediaTab: '[RAW] 매체 데이터',
  indexTab: '[INDEX] 캠페인&클래스&매체',
  targetTab: '[INDEX] 클래스 별 목표',
  // 인덱스 시트에서 "2027 과정" 구분 행 이후는 2027 과정으로 본다 (문서 기준 491행)
  cohort2027StartRow: 491,
  liveDataUrl: 'https://likelion-mkt-dashboard.vercel.app/data.enc.json',
  vercelProject: 'likelion-mkt-dashboard',
  vercelTeamSlug: 'master-8340',
  rawFallbackFrom: '2025-12-01',
  iterations: 300000,
  // 안전장치: 전체 매체 비용이 이전 대비 이 비율 이상 변하면 배포하지 않는다
  maxCostChangeRatio: 0.15,
};

// ---------- 인자 ----------
function parseArgs(argv) {
  const o = { deploy: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--deploy') o.deploy = true;
    else if (a === '--csv') o.csvDir = argv[++i];
    else if (a === '--base-plain') o.basePlain = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--notify') o.notify = true;
  }
  if (!o.out) throw new Error('--out 폴더가 필요합니다');
  if (o.deploy && o.csvDir) throw new Error('--csv 모드에서는 --deploy를 쓸 수 없습니다');
  return o;
}

// ---------- 파싱 유틸 ----------
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}
const cell = (r, i) => (r && r[i] !== undefined && r[i] !== null ? String(r[i]).trim() : '');
const isoDate = (s) => {
  const m = String(s || '').trim().match(/^(\d{4})[-\/. ]+(\d{1,2})[-\/. ]+(\d{1,2})/);
  return m ? `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}` : null;
};
const num = (s) => {
  const t = String(s ?? '').replace(/[,₩\s]/g, '');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
const nn = (v) => (v === '' || v === undefined || v === null ? null : v);

function agg(rows, keyFn, init, add) {
  const m = new Map();
  for (const u of rows) {
    const k = keyFn(u);
    let o = m.get(k);
    if (!o) { o = init(u); m.set(k, o); }
    add(o, u);
  }
  return [...m.values()];
}

// ---------- 데이터 가공 ----------
// mediaRows: 2026 시트 값 배열 (헤더 포함), indexRows: 인덱스 값 배열 (헤더 포함, 1행=index 0)
// rawRows: BigQuery raw_media_api 객체 배열 {date, campaign, ad_group, content, impressions, clicks, cost}
function buildIndex(indexRows) {
  const map = new Map(); // campaign -> {class, media, cohort}
  const firstRowOfClass = new Map(); // class -> 첫 행 번호(시트 기준)
  indexRows.slice(1).forEach((r, i) => {
    const row = i + 2;
    const camp = cell(r, 1), cls = cell(r, 2), media = cell(r, 3);
    if (cls && !firstRowOfClass.has(cls)) firstRowOfClass.set(cls, row);
    if (!camp || map.has(camp)) return;
    map.set(camp, { class: cls, media });
  });
  const cohortOf = (cls) => {
    const row = firstRowOfClass.get(cls);
    return row !== undefined && row >= CFG.cohort2027StartRow ? '2027' : '2026';
  };
  return { map, cohortOf, firstRowOfClass };
}

function buildMedia({ mediaRows, indexRows, rawRows }) {
  const idx = buildIndex(indexRows);
  // 1) 시트 행 (날짜 있는 행만)
  const sheet = mediaRows.slice(1).map((r) => ({
    date: isoDate(cell(r, 4)),
    campaign: cell(r, 5),
    ad_group: cell(r, 6),
    content: cell(r, 7),
    impressions: num(cell(r, 8)) || 0,
    clicks: num(cell(r, 9)) || 0,
    cost: num(cell(r, 10)) || 0,
  })).filter((r) => r.date);
  const sheetKeys = new Set(sheet.map((r) => r.date + '|' + r.campaign));
  // 2) 시트에 없는 날짜/캠페인만 raw_media_api 보충
  const fallback = (rawRows || []).filter(
    (r) => r.date >= CFG.rawFallbackFrom && !sheetKeys.has(r.date + '|' + r.campaign)
  );
  const all = [...sheet, ...fallback];
  // 3) 인덱스에 있는 캠페인만 집계 (미매핑 제외)
  const mapped = all.filter((r) => idx.map.has(r.campaign)).map((r) => {
    const m = idx.map.get(r.campaign);
    return { ...r, media: m.media, class: m.class };
  });
  const excludedCost = all.filter((r) => !idx.map.has(r.campaign)).reduce((a, r) => a + r.cost, 0);

  const mediaDaily = agg(mapped, (u) => [u.date, u.media, u.class].join('|'),
    (u) => ({ date: u.date, media: u.media, class: u.class, cost: 0, impressions: 0, clicks: 0 }),
    (o, u) => { o.cost += u.cost; o.impressions += u.impressions; o.clicks += u.clicks; });
  const mediaCampaign = agg(mapped, (u) => [u.campaign, u.media, u.class].join('|'),
    (u) => ({ media: u.media, class: u.class, campaign: u.campaign, cost: 0, impressions: 0, clicks: 0, is_mapped: 1 }),
    (o, u) => { o.cost += u.cost; o.impressions += u.impressions; o.clicks += u.clicks; });
  const mediaCampDaily = agg(mapped, (u) => [u.date, u.campaign].join('|'),
    (u) => ({ date: u.date, campaign: u.campaign, cost: 0, imp: 0, clk: 0 }),
    (o, u) => { o.cost += u.cost; o.imp += u.impressions; o.clk += u.clicks; });
  const mediaContent = agg(mapped, (u) => [u.campaign, u.ad_group, u.content, u.media, u.class].join('|'),
    (u) => ({ media: u.media, class: u.class, campaign: u.campaign, ad_group: nn(u.ad_group), content: nn(u.content), cost: 0, impressions: 0, clicks: 0 }),
    (o, u) => { o.cost += u.cost; o.impressions += u.impressions; o.clicks += u.clicks; });
  const mediaContentDaily = agg(mapped.filter((u) => u.date >= '2026-12-01'),
    (u) => [u.date, u.campaign, u.ad_group, u.content, u.media].join('|'),
    (u) => ({ media: u.media, date: u.date, campaign: u.campaign, ad_group: nn(u.ad_group), content: nn(u.content), cost: 0, imp: 0, clk: 0 }),
    (o, u) => { o.cost += u.cost; o.imp += u.impressions; o.clk += u.clicks; });

  return {
    mediaDaily, mediaCampaign, mediaCampDaily, mediaContent, mediaContentDaily,
    stats: {
      sheetRows: sheet.length,
      fallbackRows: fallback.length,
      mappedRows: mapped.length,
      mappedCost: mapped.reduce((a, r) => a + r.cost, 0),
      excludedCost,
      maxDate: mapped.reduce((m, r) => (r.date > m ? r.date : m), ''),
      rowsByMedia: mapped.reduce((m, r) => { m[r.media] = (m[r.media] || 0) + 1; return m; }, {}),
    },
    idx,
  };
}

function buildClasses({ targetRows, idx }) {
  const out = [];
  const seen = new Set();
  const dups = [];
  targetRows.slice(1).forEach((r) => {
    const cls = cell(r, 1);
    if (!cls) return;
    if (seen.has(cls)) { dups.push(cls); return; }
    seen.add(cls);
    out.push({
      class: cls,
      start: isoDate(cell(r, 2)),
      end: isoDate(cell(r, 3)),
      period: num(cell(r, 4)),
      target_start: num(cell(r, 5)),
      target_complete: num(cell(r, 6)),
      budget: num(cell(r, 7)),
      capacity: num(cell(r, 8)),
      training_start: isoDate(cell(r, 11)),
      cohort: idx.cohortOf(cls),
    });
  });
  return { classes: out, duplicates: dups };
}

// ---------- 암호화 (encrypt_local.html과 같은 형식) ----------
const b64 = (buf) => Buffer.from(buf).toString('base64');
async function deriveKey(password, salt) {
  const km = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: CFG.iterations, hash: 'SHA-256' }, km,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encryptJson(plainText, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plainText)));
  // 저장 전에 같은 방식으로 되돌려서 검증
  const back = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));
  if (new TextDecoder().decode(back) !== plainText) throw new Error('암호화 검증 실패');
  return JSON.stringify({ v: 1, alg: 'AES-GCM', kdf: 'PBKDF2-SHA256', iter: CFG.iterations,
    salt: b64(salt), iv: b64(iv), ct: b64(ct), made: new Date().toISOString() });
}
async function decryptJson(encText, password) {
  const o = JSON.parse(encText);
  const key = await deriveKey(password, Buffer.from(o.salt, 'base64'));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(o.iv, 'base64') }, key, Buffer.from(o.ct, 'base64'));
  return new TextDecoder().decode(pt);
}

// ---------- Google (서비스 계정, REST) ----------
async function googleToken(sa, scopes) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({
    iss: sa.client_email, scope: scopes.join(' '), aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3000,
  });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + sig }),
  });
  if (!res.ok) throw new Error('Google 토큰 발급 실패: ' + res.status);
  return (await res.json()).access_token;
}
async function sheetValues(token, sheetId, range) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(range)}`;
  const res = await fetch(url, { headers: { authorization: 'Bearer ' + token } });
  if (!res.ok) throw new Error('시트 읽기 실패: ' + range + ' ' + res.status);
  return (await res.json()).values || [];
}
async function bqRawMedia(token, fromDate) {
  const sql = `SELECT FORMAT_DATE('%F', date) AS date, campaign, IFNULL(ad_group, '') AS ad_group,
    IFNULL(content, '') AS content, SAFE_CAST(impressions AS FLOAT64) AS impressions,
    SAFE_CAST(clicks AS FLOAT64) AS clicks, SAFE_CAST(cost AS FLOAT64) AS cost
    FROM \`${CFG.gcpProject}.mkt_dashboard_test.raw_media_api\` WHERE date >= DATE '${fromDate}'`;
  const url = `https://bigquery.googleapis.com/bigquery/v2/projects/${CFG.gcpProject}/queries`;
  let res = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ query: sql, useLegacySql: false, location: CFG.bqLocation, timeoutMs: 60000, maxResults: 50000 }),
  });
  if (!res.ok) throw new Error('BigQuery 실패: ' + res.status + ' ' + (await res.text()).slice(0, 300));
  let job = await res.json();
  const out = [];
  const pushRows = (j) => (j.rows || []).forEach((r) => {
    const v = r.f.map((x) => x.v);
    out.push({ date: v[0], campaign: v[1] ?? '', ad_group: v[2] ?? '', content: v[3] ?? '',
      impressions: Number(v[4]) || 0, clicks: Number(v[5]) || 0, cost: Number(v[6]) || 0 });
  });
  pushRows(job);
  let token2 = job.pageToken;
  while (token2) {
    const r2 = await fetch(`${url}/${job.jobReference.jobId}?location=${CFG.bqLocation}&pageToken=${encodeURIComponent(token2)}`,
      { headers: { authorization: 'Bearer ' + token } });
    job = await r2.json();
    pushRows(job);
    token2 = job.pageToken;
  }
  return out;
}

// ---------- Vercel ----------
async function vercelDeploy(token, files) {
  const teams = await (await fetch('https://api.vercel.com/v2/teams', { headers: { authorization: 'Bearer ' + token } })).json();
  const team = (teams.teams || []).find((t) => t.slug === CFG.vercelTeamSlug);
  if (!team) throw new Error('Vercel 팀을 찾지 못했습니다');
  const q = `teamId=${team.id}`;
  const uploaded = [];
  for (const f of files) {
    const sha = crypto.createHash('sha1').update(f.data).digest('hex');
    const up = await fetch(`https://api.vercel.com/v2/files?${q}`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream', 'x-vercel-digest': sha, 'content-length': String(f.data.length) },
      body: f.data,
    });
    if (!up.ok) throw new Error('파일 업로드 실패: ' + f.file + ' ' + up.status);
    uploaded.push({ file: f.file, sha, size: f.data.length });
  }
  const dep = await fetch(`https://api.vercel.com/v13/deployments?${q}`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ name: CFG.vercelProject, project: CFG.vercelProject, target: 'production', files: uploaded, projectSettings: { framework: null } }),
  });
  const dj = await dep.json();
  if (!dep.ok) throw new Error('배포 생성 실패: ' + dep.status + ' ' + JSON.stringify(dj).slice(0, 300));
  // 준비 완료까지 대기 (최대 5분)
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const st = await (await fetch(`https://api.vercel.com/v13/deployments/${dj.id}?${q}`, { headers: { authorization: 'Bearer ' + token } })).json();
    if (st.readyState === 'READY') return { id: dj.id, url: st.url, state: 'READY' };
    if (st.readyState === 'ERROR' || st.readyState === 'CANCELED') throw new Error('배포 실패: ' + st.readyState);
  }
  throw new Error('배포 대기 시간 초과');
}

// ---------- 슬랙 알림 (2026 매체 알림과 같은 형식) ----------
let NOTIFY = false;
const kstNow = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
async function postSlack(text) {
  const url = process.env.SLACK_WEBHOOK_URL;
  if (!url) { console.log('슬랙 웹훅 없음, 알림 생략'); return; }
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
    if (!res.ok) console.log('슬랙 알림 실패: ' + res.status);
  } catch (e) { console.log('슬랙 알림 실패: ' + e.message); }
}
function buildSuccessMessage(report, d) {
  // 최종본 문구 (볼드 제목, 줄바꿈, 대시보드 링크)
  return [
    '*[마케팅 대시보드 업데이트 알림]*',
    '안녕하세요, 마케팅 대시보드 API 매체 데이터 업데이트 완료되었습니다.',
    '오류 발생 시 말씀 부탁드립니다. (<@U08SZTAKC5Q>)',
    '',
    '• 성공여부: 정상 :white_check_mark: (API 매체 데이터 기준)',
    `• 완료시간: ${kstNow()}`,
    '- 대시보드 바로가기 (<https://likelion-mkt-dashboard.vercel.app|https://likelion-mkt-dashboard.vercel.app>)',
  ].join('\n');
}

function buildFailureMessage(err) {
  return `❌ 마케팅 대시보드 업데이트 실패 (${kstNow()})\n에러: ${err}`;
}

// ---------- 메인 ----------
async function main() {
  const opt = parseArgs(process.argv.slice(2));
  NOTIFY = !!opt.notify;
  const log = (...a) => console.log(...a);
  await fs.mkdir(opt.out, { recursive: true });

  let mediaRows, indexRows, targetRows, rawRows = [], basePlainText, basePlain, password = null;
  if (opt.csvDir) {
    // 로컬 검증 모드: 시트 CSV와 raw 데이터(tsv) 사용
    const read = async (n) => parseCsv(await fs.readFile(path.join(opt.csvDir, n), 'utf8'));
    mediaRows = await read('csv_media.csv');
    indexRows = await read('csv_index.csv');
    targetRows = await read('csv_target.csv');
    const rawTsv = await fs.readFile(path.join(opt.csvDir, 'raw_media.tsv'), 'utf8').catch(() => '');
    rawRows = rawTsv.split(/\r?\n/).slice(1).filter(Boolean).map((l) => {
      const p = l.split('\t');
      return { date: p[0], campaign: p[2] || '', ad_group: p[3] || '', content: p[4] || '', impressions: Number(p[5]) || 0, clicks: Number(p[6]) || 0, cost: Number(p[7]) || 0 };
    });
    basePlainText = await fs.readFile(opt.basePlain, 'utf8');
  } else {
    // 운영 모드: 서비스 계정 + 비밀값
    password = process.env.DASHBOARD_PASSWORD;
    if (!password) throw new Error('DASHBOARD_PASSWORD가 없습니다');
    const sa = JSON.parse(process.env.BQ_SERVICE_ACCOUNT_JSON || '{}');
    // 계정 이메일 주소만 출력 (키 내용은 출력하지 않음)
    log('서비스 계정 이메일: ' + (sa.client_email || '확인 불가'));
    const token = await googleToken(sa, [
      'https://www.googleapis.com/auth/spreadsheets.readonly',
      'https://www.googleapis.com/auth/bigquery.readonly',
    ]);
    [mediaRows, indexRows, targetRows] = await Promise.all([
      sheetValues(token, CFG.opsSheetId, `'${CFG.mediaTab}'!A1:K`),
      sheetValues(token, CFG.inputSheetId, `'${CFG.indexTab}'!A1:E`),
      sheetValues(token, CFG.inputSheetId, `'${CFG.targetTab}'!A1:P`),
    ]);
    rawRows = await bqRawMedia(token, CFG.rawFallbackFrom);
    // 지금 배포된 데이터를 받아서 나머지 섹션 유지
    const liveText = await (await fetch(CFG.liveDataUrl + '?v=' + Date.now(), { cache: 'no-store' })).text();
    basePlainText = await decryptJson(liveText, password);
  }
  basePlain = JSON.parse(basePlainText);

  const media = buildMedia({ mediaRows, indexRows, rawRows });
  const { classes, duplicates } = buildClasses({ targetRows, idx: media.idx });
  const sumCost = (arr) => arr.reduce((a, r) => a + (r.cost || 0), 0);
  const baseCost = sumCost(basePlain.mediaDaily || []);
  const newCost = sumCost(media.mediaDaily);
  const changeRatio = baseCost ? Math.abs(newCost - baseCost) / baseCost : 0;

  const report = {
    generatedAt: new Date().toISOString(),
    rows: media.stats, classes: classes.length, classesWithCohort2027: classes.filter((c) => c.cohort === '2027').map((c) => c.class),
    duplicateClassRows: duplicates, mediaDailyRows: media.mediaDaily.length,
    mediaCostNew: newCost, mediaCostBase: baseCost, mediaCostChangeRatio: Number(changeRatio.toFixed(4)),
  };
  log(JSON.stringify(report, null, 2));

  // 안전장치
  const problems = [];
  if (!classes.length) problems.push('과정 목록이 비어 있습니다');
  if (!media.mediaDaily.length) problems.push('매체 데이터가 비어 있습니다');
  if (changeRatio > CFG.maxCostChangeRatio) problems.push(`매체 비용 변화가 ${(changeRatio * 100).toFixed(1)}%로 기준(${CFG.maxCostChangeRatio * 100}%)을 넘습니다`);
  if (problems.length) {
    await fs.writeFile(path.join(opt.out, 'build_report.json'), JSON.stringify({ ...report, problems }, null, 2));
    throw new Error('안전장치 중단: ' + problems.join(' / '));
  }

  const next = {
    ...basePlain,
    generatedAt: new Date().toISOString(),
    classes,
    mediaDaily: media.mediaDaily,
    mediaCampaign: media.mediaCampaign,
    mediaCampDaily: media.mediaCampDaily,
    mediaContent: media.mediaContent,
    mediaContentDaily: media.mediaContentDaily,
  };
  const plain = JSON.stringify(next);
  await fs.writeFile(path.join(opt.out, 'build_report.json'), JSON.stringify(report, null, 2));

  if (opt.csvDir) {
    // 로컬 검증: 평문 스냅샷은 검증용으로만 쓰고 암호화 파일은 만들지 않는다
    await fs.writeFile(path.join(opt.out, 'snapshot_check.json'), plain);
    log('검증용 평문 스냅샷 저장 (배포 대상 아님)');
    return;
  }

  const encText = await encryptJson(plain, password);
  await fs.writeFile(path.join(opt.out, 'data.enc.json'), encText);
  log('data.enc.json 저장 완료, bytes=' + encText.length);

  if (opt.deploy) {
    // 이 파일은 dashboard/auto/ 에 있고, 정적 파일은 dashboard/deploy/ 에 있다
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy');
    const staticFiles = ['index.html', 'icon-512.png', 'logo-white.png', 'robots.txt', 'vercel.json'];
    const files = [{ file: 'data.enc.json', data: Buffer.from(encText) }];
    for (const f of staticFiles) files.push({ file: f, data: await fs.readFile(path.join(root, f)) });
    const vt = process.env.VERCEL_TOKEN;
    if (!vt) throw new Error('VERCEL_TOKEN이 없습니다');
    const d = await vercelDeploy(vt, files);
    log('배포 완료: ' + JSON.stringify(d));
    if (opt.notify) await postSlack(buildSuccessMessage(report, d));
  }
}

main().catch(async (e) => {
  console.error('실패:', e.message);
  if (NOTIFY) await postSlack(buildFailureMessage(e.message));
  process.exit(1);
});
