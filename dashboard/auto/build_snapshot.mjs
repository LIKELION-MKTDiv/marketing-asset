// 2027 마케팅 대시보드 데이터 빌드 (Node 20+, 외부 패키지 없음)
//
// 매 실행마다 원천을 새로 읽어서 전부 다시 만든다. 이전 배포본에서 이어받는 것은 imageKey와 7일보다 오래된 GA4 집계뿐이다.
//  1) 매체 (2026-12-01 이후): 2027 시트 수기 탭 > 대행사 탭 > BigQuery raw_media_api. 같은 날짜, 캠페인이면 앞의 것만 사용
//     매체 (2026-11-30 이전): BigQuery raw_media_2026 (고정 이력)
//  2) 지원자, 프로필, 자소서 작성 여부: CFG.adminSource가 가리키는 어드민 탭, HRD넷 확정: 2027 시트 (개인정보는 집계 후 버림)
//  3) GA4 캠페인 전환(utm 기준), 퍼널: BigQuery analytics 데이터세트
//  4) 캠페인 매핑, 과정 목록: 2027 시트 인덱스 탭 (인덱스에 없는 캠페인은 제외하고 로그에 표시)
//  5) 암호화 후 --deploy 이면 Vercel 배포
//
// 실행: node build_snapshot.mjs --out <폴더> [--deploy] [--notify]
// 환경변수: BQ_SERVICE_ACCOUNT_JSON, DASHBOARD_PASSWORD, VERCEL_TOKEN, SLACK_WEBHOOK_URL

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const CFG = {
  gcpProject: 'ga4-bigquery-377201',
  bqLocation: 'asia-northeast3',
  inputSheetId: '1DvwPl1b5A7RlbSCa_XZzCdI_WJi5ybDBK3_3n6DYbWc',
  // 탭 이름이 바뀌어도 읽히도록 gid로 찾는다
  gid: { index: 0, target: 1471919737, manual: 775594573, agency: 528275245 },
  // 지원자 원본. 2026-12-01 이후는 2027 어드민 탭, 그 전 지원자는 2026 시트에서 읽는다.
  // 2027 탭이 다시 멈추면 '2026'으로 바꿔 2026 시트만 읽을 수 있다
  // 어드민, GA4의 과정 코드가 광고 인덱스의 과정명과 다르면 인덱스 이름으로 맞춘다
  classAlias: { 'kdt-genaidev-1st': 'HDC랩스' },
  adminSource: '2027',
  adminTabs: {
    2027: { sheetId: '1DvwPl1b5A7RlbSCa_XZzCdI_WJi5ybDBK3_3n6DYbWc', gid: 378981100, name: '어드민 지원자 시트' },
    2026: { sheetId: '1Nqsc6xvHu-V1u7jyAgPvS1il0jIs9LK6cGRs4f98Qro', gid: 462473255, name: '어드민 지원자 시트 (2026 시트, 임시)' },
  },
  dataset: 'mkt_dashboard_test',
  ga4Dataset: 'analytics_465855462',
  mediaFrom: '2026-12-01',
  // 지원자 집계 시작일 (매체 이력, GA4와 같은 기간)
  adminFrom: '2025-12-01',
  // 개인별 유입 경로 표는 이 날짜 이후 지원시작만 담는다
  peopleFrom: '2026-12-01',
  ga4From: '2025-12-01',
  ga4RefreshDays: 7,
  ga4Version: 4,
  // 지원자 유입 경로: 최근 60일 이벤트로 찾고, 지원 후 7일이 지난 건은 이미 찾은 값을 유지한다
  routeFrom: '2026-10-01',
  routeLookbackDays: 60,
  maxBytesBilled: 40e9,
  // 인덱스 시트에서 "2027 과정" 구분 행 이후는 2027 과정으로 본다 (문서 기준 491행)
  cohort2027StartRow: 491,
  liveDataUrl: 'https://likelion-mkt-dashboard.vercel.app/data.enc.json',
  vercelProject: 'likelion-mkt-dashboard',
  vercelTeamSlug: 'master-8340',
  iterations: 300000,
  // 안전장치: 전체 매체 비용이 이전 대비 이 비율 이상 변하면 배포하지 않는다
  maxCostChangeRatio: 0.15,
};

// ---------- 재시도 ----------
// 일시 오류(네트워크, 429, 5xx)는 10초, 20초, 40초, 80초 간격으로 4회 다시 시도한다 (2026 매체 수집과 같은 방식)
async function fetch(url, init = {}) {
  for (let n = 1; ; n++) {
    let why;
    try {
      const res = await globalThis.fetch(url, { signal: AbortSignal.timeout(150000), ...init });
      if (n > 4 || (res.status !== 429 && res.status < 500)) return res;
      why = 'HTTP ' + res.status;
    } catch (e) {
      why = e.cause?.code || e.message;
      if (n > 4) throw new Error(`재시도 4회 후에도 실패: ${new URL(url).host} ${why}`);
    }
    const wait = 5 * 2 ** n;
    console.log(`일시 오류(${new URL(url).host} ${why}), ${wait}초 후 재시도 ${n}/4`);
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
}

// ---------- 인자 ----------
function parseArgs(argv) {
  const o = { deploy: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--deploy') o.deploy = true;
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--notify') o.notify = true; // 완료 알림
    else if (a === '--alert') o.alert = true; // 실패 알림
  }
  if (!o.out) throw new Error('--out 폴더가 필요합니다');
  return o;
}

// ---------- 파싱 유틸 ----------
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
// 캠페인명 비교용: 앞뒤 공백, 특수 공백 정리
const norm = (s) => String(s ?? '').replace(/[\s\u00a0]+/g, ' ').trim();
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const kstToday = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const classOf = (c) => CFG.classAlias[c] || c;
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
function buildIndex(indexRows) {
  const map = new Map(); // campaign -> {class, media, cohort}
  const firstRowOfClass = new Map(); // class -> 첫 행 번호(시트 기준)
  indexRows.slice(1).forEach((r, i) => {
    const row = i + 2;
    const camp = norm(cell(r, 1)), cls = cell(r, 2), media = cell(r, 3);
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

// 시트 탭 공통 열 순서: date, campaign, group, ad, impressions, clicks, cost
function sheetMedia(rows, src) {
  return rows.slice(1).map((r) => ({
    src, date: isoDate(cell(r, 0)), campaign: norm(cell(r, 1)), ad_group: cell(r, 2), content: cell(r, 3),
    impressions: num(cell(r, 4)) || 0, clicks: num(cell(r, 5)) || 0, cost: num(cell(r, 6)) || 0,
  })).filter((r) => r.date && r.campaign);
}
function buildMedia({ historyRows, apiRows, manualRows, agencyRows, indexRows }) {
  const idx = buildIndex(indexRows);
  const key = (r) => r.date + '|' + r.campaign;
  const live = (r) => r.date >= CFG.mediaFrom;
  const manual = sheetMedia(manualRows, 'manual').filter(live);
  const manualKeys = new Set(manual.map(key));
  const agency = sheetMedia(agencyRows, 'agency').filter(live).filter((r) => !manualKeys.has(key(r)));
  const agencyKeys = new Set(agency.map(key));
  const api = apiRows.map((r) => ({ ...r, src: 'api', campaign: norm(r.campaign) }))
    .filter(live).filter((r) => !manualKeys.has(key(r)) && !agencyKeys.has(key(r)));
  const history = historyRows.map((r) => ({ ...r, src: 'history', campaign: norm(r.campaign) })).filter((r) => !live(r));
  const all = [...history, ...manual, ...agency, ...api];
  const mapped = all.filter((r) => idx.map.has(r.campaign)).map((r) => {
    const m = idx.map.get(r.campaign);
    return { ...r, media: m.media, class: m.class };
  });
  const unmapped = {};
  all.filter((r) => live(r) && !idx.map.has(r.campaign)).forEach((r) => { unmapped[r.campaign] = (unmapped[r.campaign] || 0) + r.cost; });
  const srcCost = {};
  all.filter(live).forEach((r) => { srcCost[r.src] = (srcCost[r.src] || 0) + r.cost; });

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
  // 소재 x 일자: [날짜, mediaContent 순번, 비용, 노출, 클릭]. 전체 기간을 담아 어떤 기간을 골라도 소재 표가 맞는다
  const contentAt = new Map(mediaContent.map((r, i) => [[r.campaign, r.ad_group ?? '', r.content ?? ''].join('|'), i]));
  const contentDaily = agg(mapped, (u) => [u.date, u.campaign, u.ad_group, u.content].join('|'),
    (u) => [u.date, contentAt.get([u.campaign, nn(u.ad_group) ?? '', nn(u.content) ?? ''].join('|')), 0, 0, 0],
    (o, u) => { o[2] += u.cost; o[3] += u.impressions; o[4] += u.clicks; });

  return {
    mediaDaily, mediaCampaign, mediaCampDaily, mediaContent, contentDaily,
    stats: {
      historyRows: history.length, manualRows: manual.length, agencyRows: agency.length, apiRows: api.length,
      costBySource: srcCost,
      mappedCost: mapped.reduce((a, r) => a + r.cost, 0),
      unmappedCampaigns: unmapped,
      maxDate: mapped.reduce((m, r) => (r.date > m ? r.date : m), ''),
      apiMaxDate: api.reduce((m, r) => (r.date > m ? r.date : m), ''),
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

// adminFrom 이후 지원시작만 남긴다
function adminRowsSince(rows, from) {
  const i = (rows[0] || []).findIndex((h) => String(h).trim() === '최초작성일');
  if (i < 0) throw new Error('어드민 탭에 열이 없습니다: 최초작성일');
  return rows.filter((r, n) => n === 0 || (isoDate(cell(r, i)) || '') >= from);
}

function joinAdminRows(rows2026, rows2027) {
  const head = (r) => JSON.stringify((r[0] || []).map((h) => String(h).trim()));
  if (head(rows2026) !== head(rows2027)) throw new Error('2026, 2027 어드민 탭의 열 구성이 다릅니다');
  const i = rows2026[0].findIndex((h) => String(h).trim() === '최초작성일');
  const old = adminRowsSince(rows2026, CFG.adminFrom).filter((r, n) => n === 0 || isoDate(cell(r, i)) < CFG.mediaFrom);
  return [...old, ...adminRowsSince(rows2027, CFG.mediaFrom).slice(1)];
}

// 취소 사유 분류. 선택지 3개는 정해진 항목으로, 직접 입력은 위에서부터 먼저 맞는 단어로 나눈다 (대략적인 분류)
const CANCEL_KINDS = [
  ['기타', /연락|부재중|알 수 없음|미상|화면 확인|내부 지원|아웃콜|미희망/],
  ['고민, 개인 사정', /고민|고만|생각해|재고 중|변심|개인 ?(사유|사정)|건강|몸이|입원/],
  ['내배카, 국비 자격', /내배카|내일배움|kdt|ktd|국비|국취제|국민취업|자비부담|기수강|수강 ?이력|부트캠프 이력/i],
  ['신청 실수, 재작성', /잘못|실수|착각|클릭미스|자동 신청|인줄 알고|재작성|재제출|다시 ?(쓰|작성|신청)|다시쓰|수정|타 계정/],
  ['과정 내용, 방식', /직무|진로|맞지 않|난이도|기초지식|비전공|오프라인|온라인|대면|커리큘럼|학습된|개인 공부/],
  ['멋사 다른 과정, 기수', /다음 ?기수|(백엔드|클라우드|aws|nlp|자연어|유니티|pm|ux).*(지원|희망|예정|신청|변경|진행|기다)|(지원|신청).*(백엔드|클라우드)/i],
  ['취업, 재직', /취업|취직|구직|인턴|재직|직장|회사|알바/],
  ['일정, 학업', /일정|학기|휴학|복학|재학|대학|진학|재수|졸업|자격증|전일제|학교|개월|기간/],
  ['타 부트캠프, 교육', /부트캠프|교육 플랫폼|강의/],
];
function cancelKind(text) {
  const t = String(text).trim();
  if (t === '해당 부트캠프의 일정 소화 불가') return '일정, 학업';
  if (t === '다른 부트캠프 지원 희망' || t === '다른 교육 플랫폼 수강 희망') return '타 부트캠프, 교육';
  const hit = CANCEL_KINDS.find((k) => k[1].test(t));
  return hit ? hit[0] : '기타';
}

// 지원자: 어드민 탭을 헤더 이름으로 읽고 집계값만 남긴다. 이메일은 테스트 판별에만, user_id는 중복 제거에만 쓴다.
function buildApplicants(adminRows) {
  const head = (adminRows[0] || []).map((h) => String(h).trim());
  const col = (name) => { const i = head.indexOf(name); if (i < 0) throw new Error('어드민 탭에 열이 없습니다: ' + name); return i; };
  const C = { cls: col('클래스'), start: col('최초작성일'), done: col('지원완료일'), pass: col('합불상태'), status: col('지원상태'),
    cancel: col('지원취소 사유'), uid: col('user_id'), email: col('가입 이메일'), gender: col('성별'), naeka: col('내배카 보유'),
    job: col('상태1'), essay: col('자기소개서 1'), age: col('나이') };
  const rows = adminRows.slice(1).filter((r) => cell(r, C.cls)).map((r) => {
    const cancel = cell(r, C.cancel), g = cell(r, C.gender).toLowerCase(), nk = cell(r, C.naeka).toUpperCase();
    return {
      cls: classOf(cell(r, C.cls)), uid: cell(r, C.uid), start: isoDate(cell(r, C.start)), done: isoDate(cell(r, C.done)),
      pass: cell(r, C.pass), status: cell(r, C.status), cancelled: cancel !== '', cancelText: cancel,
      test: /test|테스트/i.test(cancel) || /likelion/i.test(cell(r, C.email)),
      gender: ['female', '여', '여성', 'f'].includes(g) ? '여' : ['male', '남', '남성', 'm'].includes(g) ? '남' : '미분류',
      age: /^\d+$/.test(cell(r, C.age)) ? cell(r, C.age) : '미분류',
      naekaRaw: nk, naeka: nk === 'YES' || nk === 'NO' ? nk : 'OTHER',
      job: cell(r, C.job) || '미응답', filled: cell(r, C.essay) !== '',
    };
  });
  const group = (list, keyOf) => {
    const m = new Map();
    for (const r of list) { const k = keyOf(r), s = JSON.stringify(k); let o = m.get(s); if (!o) { o = { k, users: new Set(), n: 0 }; m.set(s, o); } o.users.add(r.uid); o.n++; }
    return [...m.values()];
  };
  // 같은 사람이 같은 과정에 같은 날 여러 번 지원하면 1명으로 센다. 지원시작, 지원완료 인원을 일자 집계와 맞추려고
  // 대표 1건에만 날짜를 남긴다 (시작은 완료한 건, 자소서를 쓴 건 우선 / 완료는 취소한 건 우선: 지원취소 집계와 같은 기준)
  const lead = (list, day, better) => {
    const m = new Map();
    for (const r of list) { if (!r[day]) continue; const k = [r.cls, r[day], r.uid, r.test].join('|'), o = m.get(k); if (!o || better(r) > better(o)) m.set(k, r); }
    return new Set(m.values());
  };
  const leadS = lead(rows, 'start', (r) => (r.done ? 2 : 0) + (r.filled ? 1 : 0)), leadD = lead(rows, 'done', (r) => (r.cancelled ? 1 : 0));
  const once = rows.map((r) => ({ ...r, start: leadS.has(r) ? r.start : null, done: leadD.has(r) ? r.done : null })).filter((r) => r.start || r.done);
  // 취소 사유는 3건 이상 나온 선택지만 그대로 두고, 직접 입력한 문장은 옮기지 않는다
  const inPeople = rows.filter((r) => r.start && r.start >= CFG.peopleFrom);
  const cancelCount = {};
  inPeople.forEach((r) => { if (r.cancelText) cancelCount[r.cancelText] = (cancelCount[r.cancelText] || 0) + 1; });
  // 개인별 행: 이름, 연락처, 이메일, 생년월일, 학교·직장 상세, 자기소개서는 담지 않는다
  const people = inPeople.filter((r) => !r.test && r.uid && leadS.has(r)).map((r) => [r.cls, r.start, r.done, r.uid, r.age, r.gender, r.status, r.pass,
    r.naeka === 'OTHER' ? '미응답' : r.naeka, r.job, r.cancelText ? (cancelCount[r.cancelText] >= 3 ? r.cancelText : '기타 (직접 입력)') : '']);
  const applicant = group(once, (r) => [r.cls, r.start, r.done, r.pass, r.status, r.test, r.cancelled]).map(({ k, users }) => ({
    class: k[0], start_date: k[1], complete_date: k[2], pass_status: k[3], apply_status: k[4], is_test: k[5], is_cancelled: k[6], n: users.size }));
  const applicantProfile = group(once, (r) => [r.cls, r.start, r.done, r.age, r.gender, r.naeka, r.test, r.cancelled, r.job])
    .map(({ k, users }) => [...k.slice(0, 8), users.size, k[8]]);
  const essayFlag = group(once.filter((r) => r.start), (r) => [r.cls, r.start, r.test ? 1 : 0, r.filled ? 1 : 0, r.naekaRaw]).map(({ k, n }) => [...k, n]);
  const real = rows.filter((r) => !r.test);
  const starts = group(real.filter((r) => r.start && r.start >= CFG.adminFrom), (r) => [r.cls, r.start]).map(({ k, users }) => ({ cls: k[0], date: k[1], n: users.size }));
  const dones = group(real.filter((r) => r.done && r.done >= CFG.adminFrom), (r) => [r.cls, r.done]).map(({ k, users }) => ({ cls: k[0], date: k[1], n: users.size }));
  const cancels = group(real.filter((r) => r.cancelled && r.done && r.done >= CFG.adminFrom), (r) => [r.cls, r.done]).map(({ k, users }) => ({ cls: k[0], date: k[1], n: users.size }));
  // 취소 사유: 원문은 담지 않고 과정, 지원완료일, 분류별 인원만 남긴다 (지원취소 수와 같은 대상)
  // 같은 사람이 같은 날 같은 과정에 여러 번 지원했으면 처음 한 건만 센다
  const seen = new Set();
  const cancelReasons = group(real.filter((r) => { const k = [r.cls, r.done, r.uid].join('|'); return r.cancelled && r.done && r.done >= CFG.adminFrom && !seen.has(k) && seen.add(k); }), (r) => [r.cls, r.done, cancelKind(r.cancelText)]).map(({ k, users }) => [...k, users.size]);
  return { applicant, applicantProfile, essayFlag, starts, dones, cancels, cancelReasons, people,
    stats: { rows: rows.length, starts: starts.reduce((a, r) => a + r.n, 0), completes: dones.reduce((a, r) => a + r.n, 0),
      maxStart: rows.reduce((m, r) => (r.start && r.start > m ? r.start : m), '') } };
}

const ROUTE_AT = 11; // applicantRoutes 행에서 유입 구분이 시작되는 위치
function buildRoutes(people, routeRows, base, today) {
  const found = new Map(routeRows.map((v) => [v[0] + '|' + classOf(v[1]), v.slice(2).map((x) => x ?? '')]));
  const kept = new Map((base.applicantRoutes || []).filter((r) => r[ROUTE_AT] !== '매칭 안 됨').map((r) => [r[3] + '|' + classOf(r[0]), r.slice(ROUTE_AT)]));
  // 유입 분류 기준(ga4Version)이 바뀌면 지난 건도 새 기준으로 다시 찾는다
  const settled = base.ga4Version === CFG.ga4Version ? addDays(today, -7) : '';
  return people.map((p) => {
    const k = p[3] + '|' + p[0], old = kept.get(k);
    return [...p, ...((p[1] && p[1] < settled && old) || found.get(k) || old || ['매칭 안 됨', '', '', '', '', '', ''])];
  }).sort((a, b) => (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0));
}

function buildClassDaily(mediaDaily, ap) {
  const m = new Map();
  const at = (cls, date) => { const k = cls + '|' + date; if (!m.has(k)) m.set(k, { class: cls, date, cost: 0, impressions: 0, clicks: 0, apply_start: 0, apply_complete: 0, apply_cancelled: 0 }); return m.get(k); };
  mediaDaily.filter((r) => r.class).forEach((r) => { const o = at(r.class, r.date); o.cost += r.cost; o.impressions += r.impressions; o.clicks += r.clicks; });
  ap.starts.forEach((r) => { at(r.cls, r.date).apply_start += r.n; });
  ap.dones.forEach((r) => { at(r.cls, r.date).apply_complete += r.n; });
  ap.cancels.forEach((r) => { at(r.cls, r.date).apply_cancelled += r.n; });
  return [...m.values()].sort((a, b) => (a.class < b.class ? -1 : a.class > b.class ? 1 : a.date < b.date ? -1 : 1));
}

function buildHrd(targetRows) {
  const m = new Map();
  targetRows.slice(1).forEach((r) => {
    const cls = cell(r, 1); if (!cls) return;
    const v = num(cell(r, 15));
    m.set(cls, v === null ? (m.get(cls) ?? null) : (m.get(cls) || 0) + v);
  });
  return [...m.entries()];
}

// 날짜별 HRD넷 확정 인원: [과정, 날짜, 인원], 인원이 바뀐 날만 담는다.
// 이전 배포본의 기록에 목표 시트 P열의 오늘 값을 이어 붙인다. 이전 기록이 없으면 hrd_history_seed.json(HRD넷 모니터링 시트의 과거 기록)에서 시작한다
function updateHrdDaily(prevRows, confirmed, today) {
  const last = new Map(), now = new Map(confirmed.filter(([, n]) => n !== null));
  // 같은 날 여러 번 갱신하면 오늘 값은 마지막 값으로 바꾼다
  const rows = prevRows.filter(([c, d]) => !(d === today && now.has(c)));
  rows.forEach(([c, d, n]) => { const l = last.get(c); if (!l || d > l[0]) last.set(c, [d, n]); });
  now.forEach((n, c) => { const l = last.get(c); if (!l || l[1] !== n) rows.push([c, today, n]); });
  return rows.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
}

// ---------- GA4 SQL ----------
// 세션의 첫 utm 랜딩 1건에 그 세션의 지원 이벤트를 귀속한다 (세션당 랜딩 1행이라 중복 집계 없음). 건수는 이벤트 발생 수.
function ga4Source(columns, from) {
  const s = from.replace(/-/g, ''), t = `${CFG.gcpProject}.${CFG.ga4Dataset}`;
  return `daily AS (SELECT DISTINCT _TABLE_SUFFIX AS ymd FROM \`${t}.events_*\` WHERE _TABLE_SUFFIX BETWEEN '${s}' AND '20991231'),
ev AS (SELECT ${columns} FROM \`${t}.events_*\` WHERE _TABLE_SUFFIX BETWEEN '${s}' AND '20991231'
  UNION ALL SELECT ${columns} FROM \`${t}.events_intraday_*\` WHERE _TABLE_SUFFIX BETWEEN '${s}' AND '20991231' AND _TABLE_SUFFIX NOT IN (SELECT ymd FROM daily))`;
}
// 과정 광고 캠페인명: kdt가 들어가거나, HDC랩스처럼 hdc01로 시작한다
const isCourseUtm = (c) => `(LOWER(${c}) LIKE '%kdt%' OR STARTS_WITH(LOWER(${c}), 'hdc01'))`;
function sqlGa4Campaign(from) {
  const cols = `DATE(TIMESTAMP_MICROS(event_timestamp),'Asia/Seoul') AS d, event_name AS n, event_timestamp AS t, user_pseudo_id AS p,
    (SELECT ep.value.int_value FROM UNNEST(event_params) ep WHERE ep.key='ga_session_id' LIMIT 1) AS sid,
    (SELECT ep.value.string_value FROM UNNEST(event_params) ep WHERE ep.key='page_location' LIMIT 1) AS loc`;
  return `WITH ${ga4Source(cols, from)},
land AS (SELECT p, sid, d, loc FROM ev WHERE n='page_view' AND REGEXP_CONTAINS(LOWER(loc), r'[?&](utm_campaign|utm_source|utm_medium)=') QUALIFY ROW_NUMBER() OVER (PARTITION BY p, sid ORDER BY t, loc)=1),
u AS (SELECT p, sid, d, REGEXP_REPLACE(IFNULL(REGEXP_EXTRACT(loc, r'(?i)[?&]utm_campaign=([^&#]*)'),'(none)'), r'(?i)%3b', ';') AS c, IFNULL(REGEXP_EXTRACT(loc, r'(?i)[?&]utm_term=([^&#]*)'),'(none)') AS term, IFNULL(REGEXP_EXTRACT(loc, r'(?i)[?&]utm_content=([^&#]*)'),'(none)') AS cont FROM land),
lab AS (SELECT p, sid, d, SPLIT(c,';')[SAFE_OFFSET(0)] AS campaign, COALESCE(SPLIT(c,';')[SAFE_OFFSET(1)], term) AS ad_group, COALESCE(SPLIT(c,';')[SAFE_OFFSET(2)], cont) AS ad_content FROM u
  WHERE ${isCourseUtm('c')} AND (NOT REGEXP_CONTAINS(LOWER(c), r'kdtall_|likelionall_|brand|competitors') OR LOWER(c) LIKE 'hdc01_google_search_brand%' OR LOWER(c) LIKE 'kdtgm06_google_search_2606_new%' OR LOWER(c) LIKE 'kdtall_google_demandgen_mtp_clickmax_2609_new%')
  AND NOT REGEXP_CONTAINS(LOWER(c), r'kakao_notice|kakao_talk|kakao_message|kakao_popup|kakao_url_share|bigin|push_content|push_sms|push_notitalk|push_friendtalk|push_mail|push_etc|banner_content|guidebook_popup|applystart|bootcamp_all|likelion_url_share|likelion_popup|likelion_aligo|likelion_push|hrdnet_url_share|prelive|channeltalk'))
SELECT FORMAT_DATE('%F', lab.d) AS date, IF(campaign LIKE '%naver_search%', ad_group, campaign) AS campaign, ad_group, ad_content,
  COUNTIF(n='kdt_apply_btn_click') AS btn, COUNTIF(n='kdt_apply_pageview') AS pv, COUNTIF(n='kdt_apply_next_btn_click') AS nxt,
  COUNTIF(n='kdt_apply_write_start') AS wr, COUNTIF(n='kdt_apply_complete_pageview') AS cp
FROM lab LEFT JOIN ev ON ev.p=lab.p AND ev.sid=lab.sid AND ev.d=lab.d AND STARTS_WITH(ev.n,'kdt_apply')
WHERE lab.d >= DATE '${from}' GROUP BY 1,2,3,4
HAVING btn + pv + nxt + wr + cp > 0`;
}
function sqlGa4Funnel(from) {
  const cols = `DATE(TIMESTAMP_MICROS(event_timestamp),'Asia/Seoul') AS d, event_name AS n, user_pseudo_id AS p,
    REGEXP_EXTRACT((SELECT ep.value.string_value FROM UNNEST(event_params) ep WHERE ep.key='page_location' LIMIT 1), r'https?://[^/]+(/[^?#]*)') AS path`;
  return `WITH ${ga4Source(cols, from)}
SELECT FORMAT_DATE('%F', d) AS date, IFNULL(REGEXP_EXTRACT(path, r'^/(?:school|plugin)/(kdt-[^/]+)'), '') AS cls,
  CASE WHEN REGEXP_CONTAINS(path, r'^/(?:school|plugin)/kdt-[^/]+/?$') THEN 'detail' WHEN REGEXP_CONTAINS(path, r'^/(?:school|plugin)/kdt-[^/]+/kdt-apply') THEN 'apply_sub' ELSE 'other' END AS kind,
  n, COUNT(*) AS events, COUNT(DISTINCT p) AS users
FROM ev WHERE d >= DATE '${from}' AND (n='kdt_apply_btn_click' OR (n='page_view' AND REGEXP_CONTAINS(path, r'^/(?:school|plugin)/kdt-[^/]+/?$')))
GROUP BY 1,2,3,4`;
}
// 지원서(user_id + 과정)별 유입 경로
//  지원시작 유입: 그 과정의 첫 지원페이지 조회가 일어난 세션의 캠페인
//  첫유입: 그 user_id가 처음 쓴 기기(user_pseudo_id)의 최초 획득 캠페인 중 kdt, hdc01 캠페인만 (기존 구글 시트와 같은 정의)
function sqlGa4Routes(from) {
  const ep = (k, t) => `(SELECT ep.value.${t} FROM UNNEST(event_params) ep WHERE ep.key='${k}' LIMIT 1)`;
  const cols = `user_id AS uid, user_pseudo_id AS p, ${ep('ga_session_id', 'int_value')} AS sid, event_timestamp AS t, event_name AS n,
    REGEXP_EXTRACT(${ep('page_location', 'string_value')}, r'/(?:school|plugin)/(kdt-[^/?#]+)') AS class_path,
    REGEXP_EXTRACT(${ep('page_url', 'string_value')}, r'^https?://([^/]+)') AS host, traffic_source.name AS ft,
    COALESCE(session_traffic_source_last_click.manual_campaign.campaign_name, session_traffic_source_last_click.cross_channel_campaign.campaign_name, collected_traffic_source.manual_campaign_name, ${ep('campaign', 'string_value')}) AS camp,
    COALESCE(session_traffic_source_last_click.manual_campaign.term, collected_traffic_source.manual_term, ${ep('term', 'string_value')}) AS term,
    COALESCE(session_traffic_source_last_click.manual_campaign.content, collected_traffic_source.manual_content, ${ep('content', 'string_value')}) AS cont`;
  return `WITH ${ga4Source(cols, from)},
su AS (SELECT p, sid, MAX(uid) AS suid FROM ev WHERE STARTS_WITH(n,'kdt_apply') OR n='session_start' GROUP BY 1,2),
acq AS (SELECT p, sid, ARRAY_AGG(STRUCT(REGEXP_REPLACE(camp, r'(?i)%3b', ';') AS camp, term, cont) ORDER BY t LIMIT 1)[OFFSET(0)] AS a FROM ev WHERE n='session_start' GROUP BY 1,2),
f AS (SELECT ev.p, ev.sid, ev.t, ev.class_path, su.suid FROM ev JOIN su USING (p,sid)
  WHERE n='kdt_apply_pageview' AND host='bootcamp.likelion.net' AND class_path IS NOT NULL AND suid IS NOT NULL
  QUALIFY ROW_NUMBER() OVER (PARTITION BY suid, class_path ORDER BY t)=1),
fp AS (SELECT uid, p FROM ev WHERE IFNULL(uid,'') != '' GROUP BY 1,2 QUALIFY ROW_NUMBER() OVER (PARTITION BY uid ORDER BY MIN(t))=1),
ft AS (SELECT ev.uid, ARRAY_AGG(REGEXP_REPLACE(ev.ft, r'(?i)%3b', ';') ORDER BY ev.t LIMIT 1)[OFFSET(0)] AS first_camp FROM ev JOIN fp USING (uid,p) WHERE ${isCourseUtm('ev.ft')} GROUP BY 1),
x AS (SELECT f.*, a.camp AS camp_full, SPLIT(a.camp,';') AS s, a.term AS a_term, a.cont AS a_cont, SPLIT(ft.first_camp,';') AS z FROM f LEFT JOIN acq USING (p,sid) LEFT JOIN ft ON ft.uid=f.suid)
SELECT suid, class_path,
  CASE WHEN camp_full IS NULL THEN '확인 불가' WHEN STARTS_WITH(camp_full,'(') THEN '광고 외 유입'
    WHEN ${isCourseUtm('camp_full')} AND (NOT REGEXP_CONTAINS(LOWER(camp_full), r'kdtall_|likelionall_|brand|competitors') OR LOWER(camp_full) LIKE 'hdc01_google_search_brand%' OR LOWER(camp_full) LIKE 'kdtgm06_google_search_2606_new%' OR LOWER(camp_full) LIKE 'kdtall_google_demandgen_mtp_clickmax_2609_new%')
      AND NOT REGEXP_CONTAINS(LOWER(camp_full), r'kakao_notice|kakao_talk|kakao_message|kakao_popup|kakao_url_share|bigin|push_content|push_sms|push_notitalk|push_friendtalk|push_mail|push_etc|banner_content|guidebook_popup|applystart|bootcamp_all|likelion_url_share|likelion_popup|likelion_aligo|likelion_push|hrdnet_url_share|prelive|channeltalk') THEN '과정 광고'
    ELSE 'CRM·브랜드 등' END AS route_type,
  CASE WHEN LOWER(s[SAFE_OFFSET(0)]) LIKE '%naver_search%' THEN COALESCE(s[SAFE_OFFSET(1)], a_term) ELSE s[SAFE_OFFSET(0)] END AS campaign,
  COALESCE(s[SAFE_OFFSET(1)], a_term) AS ad_group, COALESCE(s[SAFE_OFFSET(2)], a_cont) AS ad,
  z[SAFE_OFFSET(0)] AS f_campaign, z[SAFE_OFFSET(1)] AS f_group, z[SAFE_OFFSET(2)] AS f_ad
FROM x`;
}
const routeStart = (base, today) => { const d = addDays(today, -CFG.routeLookbackDays); return base.applicantRoutes ? d : (d < CFG.routeFrom ? d : CFG.routeFrom); };

// 이미 새 기준으로 만든 배포본이면 최근 며칠만 다시 조회하고, 아니면 전체 기간을 조회한다
const ga4Start = (base, today) => (base.ga4Version === CFG.ga4Version ? addDays(today, -CFG.ga4RefreshDays) : CFG.ga4From);
const mergeGa4 = (oldRows, newRows, from) => [...(from === CFG.ga4From ? [] : (oldRows || []).filter((r) => r[0] < from)), ...newRows]
  .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

// ---------- 출처별 업데이트 시점 (홈 탭 하단 표) ----------
// API 매체: BigQuery 적재 시각. GA4: BigQuery에 들어온 마지막 이벤트 시각.
// 시트 탭: 구글이 탭별 수정 시각을 주지 않으므로, 직전 배포본과 값이 달라진 것을 처음 확인한 시각을 쓴다. 비교할 이전 값이 없으면 null.
const API_LABEL = { meta: '메타', google: '구글', naver_sa: '네이버 SA', tiktok: '틱톡' };
function buildSources(src, ap, base, nowKst) {
  const prev = new Map((base.sources || []).map((s) => [s.key, s]));
  const maxDate = (rows) => rows.reduce((m, r) => (r.date > m ? r.date : m), '') || null;
  const sheet = (key, name, content, dataTo) => {
    const digest = crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 16);
    const p = prev.get(key);
    return { key, name, kind: 'sheet', updated_at: !p ? null : p.digest === digest ? p.updated_at : nowKst, data_to: dataTo, digest };
  };
  const manual = sheetMedia(src.manualRows, 'manual'), agency = sheetMedia(src.agencyRows, 'agency');
  return [
    ...src.apiLoad.map((v) => ({ key: 'api_' + v[0], name: 'API 매체 · ' + (API_LABEL[v[0]] || v[0]), kind: 'api', updated_at: v[1], data_to: v[2] }))
      .sort((a, b) => (a.key < b.key ? -1 : 1)),
    sheet('agency', '대행사 매체 시트', agency, maxDate(agency)),
    sheet('manual', '수기 매체 시트', manual, maxDate(manual)),
    { key: 'ga4', name: 'GA4', kind: 'ga4', updated_at: src.ga4LastEvent, data_to: (src.ga4LastEvent || '').slice(0, 10) || null },
    sheet('admin', CFG.adminTabs[CFG.adminSource].name, [ap.applicant, ap.applicantProfile, ap.essayFlag], ap.stats.maxStart || null),
  ];
}

// ---------- 조립과 점검 ----------
function assemble(src, base, today) {
  const media = buildMedia(src);
  const { classes, duplicates } = buildClasses({ targetRows: src.targetRows, idx: media.idx });
  const ap = buildApplicants(src.adminRows);
  const classDaily = buildClassDaily(media.mediaDaily, ap);
  const applicantRoutes = buildRoutes(ap.people, src.routeRows, base, today);
  const routeTypes = applicantRoutes.reduce((m, r) => { m[r[ROUTE_AT]] = (m[r[ROUTE_AT]] || 0) + 1; return m; }, {});
  const sources = buildSources(src, ap, base, kstNow());
  const ga4Campaign = mergeGa4(base.ga4Campaign, src.ga4CampaignRows, src.ga4From);
  // 비용이 없어도 인덱스에 있고 GA4 지원 성과가 있는 캠페인은 비용 0으로 목록에 넣는다
  const listed = new Set(media.mediaCampaign.map((r) => r.campaign));
  for (const [, c] of ga4Campaign) {
    const m = media.idx.map.get(c);
    if (!m || listed.has(c)) continue;
    listed.add(c);
    media.mediaCampaign.push({ media: m.media, class: m.class, campaign: c, cost: 0, impressions: 0, clicks: 0, is_mapped: 1 });
  }
  const ga4Funnel = mergeGa4((base.ga4Funnel || []).map((r) => [r[0], classOf(r[1]), ...r.slice(2)]), src.ga4FunnelRows, src.ga4From);
  const sum = (arr, f) => arr.reduce((a, r) => a + (f(r) || 0), 0);
  const maxOf = (arr) => arr.reduce((m, r) => (r[0] > m ? r[0] : m), '');
  const costNew = sum(media.mediaDaily, (r) => r.cost), costBase = sum(base.mediaDaily || [], (r) => r.cost);
  const change = costBase ? Math.abs(costNew - costBase) / costBase : 0;
  const baseStarts = sum(base.classDaily || [], (r) => r.apply_start);
  const report = {
    generatedAt: new Date().toISOString(), media: media.stats, applicant: ap.stats,
    ga4: { from: src.ga4From, maxDate: maxOf(ga4Campaign), btn: sum(ga4Campaign, (r) => r[4]), pv: sum(ga4Campaign, (r) => r[5]), complete: sum(ga4Campaign, (r) => r[8]), funnelRows: ga4Funnel.length },
    applicantRoutes: { rows: applicantRoutes.length, types: routeTypes },
    cancelReasons: ap.cancelReasons.reduce((m, r) => { m[r[2]] = (m[r[2]] || 0) + r[3]; return m; }, {}),
    sources: sources.map((s) => [s.name, s.updated_at, s.data_to].join(' | ')),
    // 12시간 넘게 새로 수집되지 않은 API 매체 (하루 4번 수집하므로 연속 실패를 뜻한다)
    staleApi: sources.filter((s) => s.kind === 'api' && Date.now() - Date.parse(s.updated_at.replace(' ', 'T') + ':00+09:00') > 12 * 3600e3)
      .map((s) => `${s.name.split(' · ')[1]} ${s.updated_at.slice(5)} 이후 수집 안 됨`)
      // 지원자는 매일 들어오므로 어제와 오늘 지원시작이 한 건도 없으면 어드민 시트 연동이 멈춘 것으로 본다
      .concat(ap.stats.maxStart < addDays(today, -1) ? [`지원자 데이터 ${ap.stats.maxStart.slice(5)} 이후 없음`] : []),
    classDaily: { rows: classDaily.length, from: classDaily.reduce((m, r) => (r.date < m ? r.date : m), '9999'), cost: sum(classDaily, (r) => r.cost) },
    classes: classes.length, duplicateClassRows: duplicates, mediaCostNew: costNew, mediaCostBase: costBase, mediaCostChangeRatio: Number(change.toFixed(4)),
  };
  const problems = [];
  if (!classes.length) problems.push('과정 목록이 비어 있습니다');
  if (!media.stats.historyRows) problems.push('2026 매체 이력이 비어 있습니다');
  if (!media.stats.manualRows) problems.push('수기 매체 데이터가 비어 있습니다');
  if (!media.stats.agencyRows) problems.push('대행사 매체 데이터가 비어 있습니다');
  if (media.stats.apiMaxDate < addDays(today, -2)) problems.push('API 매체 데이터가 ' + (media.stats.apiMaxDate || '없음') + '에서 멈춰 있습니다');
  if (report.ga4.maxDate < addDays(today, -2)) problems.push('GA4 데이터가 ' + (report.ga4.maxDate || '없음') + '에서 멈춰 있습니다');
  if (ap.stats.starts < baseStarts * 0.9) problems.push(`지원시작이 ${baseStarts}건에서 ${ap.stats.starts}건으로 줄었습니다`);
  if (change > CFG.maxCostChangeRatio) problems.push(`매체 비용 변화가 ${(change * 100).toFixed(1)}%로 기준(${CFG.maxCostChangeRatio * 100}%)을 넘습니다`);
  const hrdConfirmed = buildHrd(src.targetRows), hrdDaily = updateHrdDaily(base.hrdDaily || src.hrdSeed, hrdConfirmed, today);
  const next = {
    ...base, period_from: CFG.adminFrom, generatedAt: report.generatedAt, classes, classDaily,
    mediaDaily: media.mediaDaily, mediaCampaign: media.mediaCampaign, mediaCampDaily: media.mediaCampDaily,
    mediaContent: media.mediaContent, contentDaily: media.contentDaily, mediaContentDaily: undefined,
    applicant: ap.applicant, applicantProfile: ap.applicantProfile, essayFlag: ap.essayFlag, cancelReasons: ap.cancelReasons, hrdConfirmed, hrdDaily,
    sources, applicantRoutes, ga4Campaign, ga4Funnel, ga4FirstApply: [], ga4Version: CFG.ga4Version,
  };
  return { next, report, problems };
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
async function sheetTitles(token, sheetId) {
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=sheets.properties(sheetId,title)`, { headers: { authorization: 'Bearer ' + token } });
  if (!res.ok) throw new Error('시트 탭 목록 읽기 실패: ' + res.status);
  return new Map(((await res.json()).sheets || []).map((s) => [s.properties.sheetId, s.properties.title]));
}
async function bqQuery(token, label, sql) {
  const url = `https://bigquery.googleapis.com/bigquery/v2/projects/${CFG.gcpProject}/queries`;
  const auth = { authorization: 'Bearer ' + token };
  const read = async (res) => { if (!res.ok) throw new Error(`BigQuery 실패(${label}): ${res.status} ${(await res.text()).slice(0, 300)}`); return res.json(); };
  let job = await read(await fetch(url, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ query: sql, useLegacySql: false, location: CFG.bqLocation, timeoutMs: 60000, maxResults: 20000, maximumBytesBilled: String(CFG.maxBytesBilled) }),
  }));
  const id = job.jobReference.jobId;
  const page = (tok) => fetch(`${url}/${id}?location=${CFG.bqLocation}&timeoutMs=60000&maxResults=20000${tok ? '&pageToken=' + encodeURIComponent(tok) : ''}`, { headers: auth }).then(read);
  for (let i = 0; !job.jobComplete; i++) { if (i >= 5) throw new Error(`BigQuery 시간 초과(${label})`); job = await page(); }
  const out = [];
  for (;;) {
    (job.rows || []).forEach((r) => out.push(r.f.map((x) => x.v)));
    if (!job.pageToken) return out;
    job = await page(job.pageToken);
  }
}
const mediaSql = (table, dateCol, where) => `SELECT FORMAT_DATE('%F', ${dateCol}), campaign, IFNULL(ad_group, ''), IFNULL(content, ''), impressions, clicks, cost
  FROM \`${CFG.gcpProject}.${CFG.dataset}.${table}\` WHERE ${where}`;
const sqlApiLoad = () => `SELECT source, FORMAT_TIMESTAMP('%F %H:%M', MAX(collected_at), 'Asia/Seoul'), FORMAT_DATE('%F', MAX(date))
  FROM \`${CFG.gcpProject}.${CFG.dataset}.raw_media_api\` WHERE date >= DATE '${CFG.mediaFrom}' GROUP BY 1`;
const sqlGa4Last = (from) => `WITH ${ga4Source('event_timestamp AS t', from)}
SELECT FORMAT_TIMESTAMP('%F %H:%M', TIMESTAMP_MICROS(MAX(t)), 'Asia/Seoul') FROM ev`;
const toMedia = (v) => ({ date: v[0], campaign: v[1] ?? '', ad_group: v[2] ?? '', content: v[3] ?? '', impressions: Number(v[4]) || 0, clicks: Number(v[5]) || 0, cost: Number(v[6]) || 0 });
const toCampaign = (v) => [v[0], v[1] ?? '', v[2] ?? '', v[3] ?? '', ...v.slice(4).map(Number)];
const toFunnel = (v) => [v[0], classOf(v[1] ?? ''), v[2], v[3], Number(v[4]), Number(v[5])];

async function loadSources(token, base, today) {
  const titles = await sheetTitles(token, CFG.inputSheetId);
  const tab = (k, cols) => {
    const t = titles.get(CFG.gid[k]);
    if (!t) throw new Error('2027 시트에서 탭을 찾지 못했습니다: gid ' + CFG.gid[k]);
    return sheetValues(token, CFG.inputSheetId, `'${t.replace(/'/g, "''")}'!${cols}`);
  };
  const adminTab = async () => {
    const read = async (a) => {
      const t = (await sheetTitles(token, a.sheetId)).get(a.gid);
      if (!t) throw new Error(a.name + ' 탭을 찾지 못했습니다: gid ' + a.gid);
      return sheetValues(token, a.sheetId, `'${t.replace(/'/g, "''")}'!A1:AG`);
    };
    if (CFG.adminSource === '2026') return adminRowsSince(await read(CFG.adminTabs[2026]), CFG.adminFrom);
    // 2027 시트에는 mediaFrom 이후만 있으므로 그 이전 지원자는 2026 시트에서 이어 붙인다
    return joinAdminRows(await read(CFG.adminTabs[2026]), await read(CFG.adminTabs[2027]));
  };
  const ga4From = ga4Start(base, today);
  const [indexRows, targetRows, manualRows, agencyRows, adminRows, hist, api, gc, gf, apiLoad, ga4Last, routeRows] = await Promise.all([
    tab('index', 'A1:E'), tab('target', 'A1:P'), tab('manual', 'A1:H'), tab('agency', 'A1:H'), adminTab(),
    bqQuery(token, '2026 이력', mediaSql('raw_media_2026', 'report_date', `report_date < DATE '${CFG.mediaFrom}'`)),
    bqQuery(token, 'API 매체', mediaSql('raw_media_api', 'date', `date >= DATE '${CFG.mediaFrom}'`)),
    bqQuery(token, 'GA4 캠페인', sqlGa4Campaign(ga4From)),
    bqQuery(token, 'GA4 퍼널', sqlGa4Funnel(ga4From)),
    bqQuery(token, 'API 적재 시각', sqlApiLoad()),
    bqQuery(token, 'GA4 최신 시각', sqlGa4Last(addDays(today, -3))),
    bqQuery(token, '지원자 유입 경로', sqlGa4Routes(routeStart(base, today))),
  ]);
  return { indexRows, targetRows, manualRows, agencyRows, adminRows, historyRows: hist.map(toMedia), apiRows: api.map(toMedia),
    ga4CampaignRows: gc.map(toCampaign), ga4FunnelRows: gf.map(toFunnel), ga4From,
    routeRows, apiLoad, ga4LastEvent: ga4Last[0]?.[0] ?? null };
}

// ---------- Vercel ----------
async function vercelDeploy(token, files) {
  const teams = await (await fetch('https://api.vercel.com/v2/teams', { headers: { authorization: 'Bearer ' + token } })).json();
  const team = (teams.teams || []).find((t) => t.slug === CFG.vercelTeamSlug);
  if (!team) throw new Error('Vercel 팀을 찾지 못했습니다');
  const q = `teamId=${team.id}`;
  // 서버 함수(api/)가 쓰는 값. DASHBOARD_PASSWORD는 데이터 키, DASHBOARD_REFRESH_TOKEN은 새로고침 버튼용이다.
  // 등록에 실패해도 이전에 등록된 값이 남아 있으므로 배포는 계속한다
  for (const key of ['DASHBOARD_PASSWORD', 'DASHBOARD_REFRESH_TOKEN']) {
    if (!process.env[key]) { console.log('환경변수 없음, 등록 생략: ' + key); continue; }
    const env = await fetch(`https://api.vercel.com/v10/projects/${CFG.vercelProject}/env?${q}&upsert=true`, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ key, value: process.env[key], type: 'sensitive', target: ['production'] }),
    });
    console.log(env.ok ? '환경변수 등록 완료: ' + key : '환경변수 등록 실패: ' + key + ' ' + env.status);
  }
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
let ALERT = false;
const kstNow = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
async function postSlack(text) {
  const url = process.env.SLACK_WEBHOOK_URL;
  if (!url) { console.log('슬랙 웹훅 없음, 알림 생략'); return; }
  try {
    // 같은 메시지가 두 번 가지 않도록 슬랙은 재시도하지 않는다
    const res = await globalThis.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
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
    report.staleApi.length ? `• 성공여부: 확인 필요 :warning: (${report.staleApi.join(', ')})` : '• 성공여부: 정상 :white_check_mark: (API 매체 데이터 기준)',
    `• 완료시간: ${kstNow()}`,
    '• <https://likelion-mkt-dashboard.vercel.app|대시보드 바로가기>',
  ].join('\n');
}

function buildFailureMessage(err) {
  return `❌ 마케팅 대시보드 업데이트 실패 (${kstNow()})\n에러: ${err}\n대시보드에는 직전 업데이트 데이터가 그대로 보입니다.`;
}

// ---------- 메인 ----------
async function main() {
  const opt = parseArgs(process.argv.slice(2));
  ALERT = !!(opt.alert || opt.notify);
  const log = (...a) => console.log(...a);
  await fs.mkdir(opt.out, { recursive: true });

  const password = process.env.DASHBOARD_PASSWORD;
  if (!password) throw new Error('DASHBOARD_PASSWORD가 없습니다');
  const sa = JSON.parse(process.env.BQ_SERVICE_ACCOUNT_JSON || '{}');
  log('서비스 계정 이메일: ' + (sa.client_email || '확인 불가'));
  const token = await googleToken(sa, [
    'https://www.googleapis.com/auth/spreadsheets.readonly',
    'https://www.googleapis.com/auth/bigquery.readonly',
  ]);
  const liveText = await (await fetch(CFG.liveDataUrl + '?v=' + Date.now(), { cache: 'no-store' })).text();
  const base = JSON.parse(await decryptJson(liveText, password));
  const today = kstToday();
  const hrdSeed = base.hrdDaily ? [] : JSON.parse(await fs.readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), 'hrd_history_seed.json'), 'utf8'));
  const { next, report, problems } = assemble({ ...await loadSources(token, base, today), hrdSeed }, base, today);
  log(JSON.stringify(report, null, 2));
  await fs.writeFile(path.join(opt.out, 'build_report.json'), JSON.stringify({ ...report, problems }, null, 2));
  if (problems.length) throw new Error('안전장치 중단: ' + problems.join(' / '));
  const plain = JSON.stringify(next);

  const encText = await encryptJson(plain, password);
  await fs.writeFile(path.join(opt.out, 'data.enc.json'), encText);
  log('data.enc.json 저장 완료, bytes=' + encText.length);

  if (opt.deploy) {
    // 이 파일은 dashboard/auto/ 에 있고, 정적 파일은 dashboard/deploy/ 에 있다
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy');
    const staticFiles = ['index.html', 'icon-512.png', 'logo-white.png', 'robots.txt', 'vercel.json',
      'api/_lib.mjs', 'api/login.mjs', 'api/callback.mjs', 'api/key.mjs', 'api/logout.mjs', 'api/refresh.mjs'];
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
  if (ALERT) {
    await postSlack(buildFailureMessage(e.message));
    // 워크플로의 예비 알림이 같은 실패를 두 번 보내지 않도록 표시
    if (process.env.RUNNER_TEMP) await fs.writeFile(path.join(process.env.RUNNER_TEMP, 'slack_failure_sent'), '1');
  }
  process.exit(1);
});
