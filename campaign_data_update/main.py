import os
import re
import time, json, base64, hmac, hashlib, requests
import pandas as pd
from datetime import datetime, timedelta, date, timezone

from google.ads.googleads.client import GoogleAdsClient
from google.ads.googleads.errors import GoogleAdsException

import gspread
from google.oauth2.service_account import Credentials

# ==========================================
# 1. 통합 설정 (한국 시간 기준)
# ==========================================
kst = timezone(timedelta(hours=9))
now_kst = datetime.now(kst)
today = now_kst.date()

SINCE = today.replace(day=1).strftime("%Y/%m/%d")
UNTIL = today.strftime("%Y/%m/%d")

SPREADSHEET_ID = "1Nqsc6xvHu-V1u7jyAgPvS1il0jIs9LK6cGRs4f98Qro"
TARGET_SHEET_NAME = "[RAW] 매체 데이터"

# 💡 2026 시트 업데이트 종료일 (아래 직접 실행에만 적용. 2027 적재는 영향 없음)
LAST_DAY_2026 = date(2026, 12, 31)
CLOSING = False   # 2027-01-01 마감 실행이면 True
FAILED = []       # 이번 실행에서 실패한 매체

# 슬랙 웹훅 URL
SLACK_WEBHOOK_URL = os.environ["SLACK_WEBHOOK_URL"]

# 💡 카카오모먼트 - 대행사가 데이터 공급 중이라 기본은 꺼둠. 직접 수집 전환 시 True로.
ENABLE_KAKAO = False

KEYS = {
    "NAVER": {
        "CUSTOMER_ID": os.environ["NAVER_CUSTOMER_ID"],
        "API_KEY": os.environ["NAVER_API_KEY"],
        "SECRET": os.environ["NAVER_SECRET"]
    },
    "GOOGLE": {
        "developer_token": os.environ["GOOGLE_DEVELOPER_TOKEN"],
        "client_id": os.environ["GOOGLE_CLIENT_ID"],
        "client_secret": os.environ["GOOGLE_CLIENT_SECRET"],
        "refresh_token": os.environ["GOOGLE_REFRESH_TOKEN"],
        "login_customer_id": os.environ["GOOGLE_LOGIN_CUSTOMER_ID"],
        "customer_id": os.environ["GOOGLE_CUSTOMER_ID"]
    },
    "META": {
        "TOKEN": os.environ["META_TOKEN"],
        "AD_ACCOUNT_ID": os.environ["META_AD_ACCOUNT_ID"],
        "API_VER": os.environ.get("META_API_VER", "v19.0")
    },
    "TIKTOK": {
        "TOKEN": os.environ["TIKTOK_TOKEN"],
        "AD_ACCOUNT_ID": os.environ["TIKTOK_AD_ACCOUNT_ID"]
    },
    "KAKAO": {
        # ENABLE_KAKAO가 False인 동안은 Secrets가 없어도 에러 안 나도록 .get() 사용
        "BUSINESS_TOKEN": os.environ.get("KAKAO_BUSINESS_TOKEN", ""),
        "AD_ACCOUNT_ID": os.environ.get("KAKAO_AD_ACCOUNT_ID", "")
    }
}

def send_slack_message(message):
    # 💡 네트워크 오류 문구에는 요청 주소가 통째로 들어가므로 토큰을 가리고 길이를 제한
    message = re.sub(r"(access_token=)[^&\s'\")]+", r"\1***", str(message))[:1500]
    payload = {"text": message}
    try:
        r = requests.post(SLACK_WEBHOOK_URL, json=payload)
        r.raise_for_status()
    except Exception as e:
        print(f"❌ 슬랙 알림 실패: {e}")

def sheets_retry(fn, label, max_retry=5):
    # 💡 구글 시트 API 일시 오류(429/500/502/503) 시 대기 후 재시도: 10s → 20s → 40s → 80s
    for attempt in range(1, max_retry + 1):
        try:
            return fn()
        except gspread.exceptions.APIError as e:
            code = getattr(getattr(e, "response", None), "status_code", None)
            if code in (429, 500, 502, 503) and attempt < max_retry:
                wait = 5 * (2 ** attempt)
                print(f"⚠️ {label} 실패({code}) → {wait}초 후 재시도 {attempt}/{max_retry - 1}")
                time.sleep(wait)
                continue
            raise

def api_get_json(url, label, params=None, headers=None, max_retry=5):
    # 💡 매체 API 일시 오류 시 대기 후 재시도: 10s → 20s → 40s → 80s
    #    네트워크 오류·HTTP 429/5xx·매체가 돌려준 에러 응답을 모두 실패로 판단
    last_err = None
    for attempt in range(1, max_retry + 1):
        try:
            r = requests.get(url, params=params, headers=headers, timeout=60)
            if r.status_code == 429 or r.status_code >= 500:
                raise RuntimeError(f"HTTP {r.status_code}")
            data = r.json()
            if "error" in data:  # 메타 에러 응답
                err = data["error"]
                code = err.get("code")
                msg = f"{err.get('message')} (code={code})"
                # 토큰 만료(190)·권한 오류 등 재시도해도 안 되는 오류는 즉시 중단
                if not (err.get("is_transient") or code in (1, 2, 4, 17, 341)):
                    raise PermissionError(msg)
                raise RuntimeError(msg)
            if "code" in data and data.get("code") != 0:  # 틱톡 에러 응답
                raise RuntimeError(f"{data.get('message')} (code={data.get('code')})")
            return data
        except PermissionError:
            raise
        except Exception as e:
            last_err = e
            if attempt < max_retry:
                wait = 5 * (2 ** attempt)
                print(f"⚠️ {label} 실패({e}) → {wait}초 후 재시도 {attempt}/{max_retry - 1}")
                time.sleep(wait)
    raise RuntimeError(f"재시도 {max_retry - 1}회 후에도 실패: {last_err}")

# ==========================================
# 2. 매체별 수집 함수
# ==========================================

def fetch_naver():
    print(f"🚀 네이버 SA 수집 중... ({SINCE} ~ {UNTIL})")

    BASE_URL = "https://api.searchad.naver.com"
    CHUNK_SIZE = 500

    def make_sig(ts, method, uri, secret):
        msg = f"{ts}.{method}.{uri}"
        digest = hmac.new(
            secret.encode(),
            msg.encode(),
            hashlib.sha256
        ).digest()
        return base64.b64encode(digest).decode()

    def sa_get(uri, params=None, max_retry=5):
        # 💡 메타·틱톡과 같은 재시도 간격: 10s → 20s → 40s → 80s
        for attempt in range(1, max_retry + 1):
            try:
                ts = str(int(time.time() * 1000))
                headers = {
                    "X-Timestamp": ts,
                    "X-API-KEY": KEYS["NAVER"]["API_KEY"],
                    "X-Customer": KEYS["NAVER"]["CUSTOMER_ID"],
                    "X-Signature": make_sig(
                        ts,
                        "GET",
                        uri,
                        KEYS["NAVER"]["SECRET"]
                    ),
                    "Content-Type": "application/json"
                }

                r = requests.get(
                    BASE_URL + uri,
                    headers=headers,
                    params=params,
                    timeout=60
                )

                r.raise_for_status()
                return r.json()

            except Exception as e:
                print(f"⚠️ 네이버 API 오류 {attempt}/{max_retry}: {uri}, {e}")
                if attempt == max_retry:
                    raise RuntimeError(f"재시도 {max_retry - 1}회 후에도 실패: {e}")
                time.sleep(5 * (2 ** attempt))

    def chunks(lst, size):
        for i in range(0, len(lst), size):
            yield lst[i:i + size]

    def parse_stats(res):
        if isinstance(res, dict):
            return res.get("data", [])
        if isinstance(res, list):
            return res
        return []

    def get_stats(ids, fields, since, until):
        result = []

        if not ids:
            return result

        for chunk_ids in chunks(ids, CHUNK_SIZE):
            params = {
                "ids": ",".join(chunk_ids),
                "fields": json.dumps(fields),
                "timeRange": json.dumps({
                    "since": since,
                    "until": until
                })
            }

            res = sa_get("/stats", params)
            result.extend(parse_stats(res))
            time.sleep(0.05)

        return result

    try:
        camps = sa_get("/ncc/campaigns")

        target_camps = [
            c for c in camps
            if "kdtbc" in c.get("name", "").lower()
        ]

        if not target_camps:
            print("⚠️ 네이버 kdtbc 캠페인 없음")
            return pd.DataFrame(
                columns=["날짜", "캠페인", "그룹", "콘텐츠", "노출", "클릭", "비용"]
            )

        target_camp_ids = [c["nccCampaignId"] for c in target_camps]

        adgroup_map = {}
        for cid in target_camp_ids:
            ags = sa_get("/ncc/adgroups", {"nccCampaignId": cid})
            for ag in ags:
                agid = ag["nccAdgroupId"]
                adgroup_map[agid] = ag.get("name", "")
            time.sleep(0.05)

        ag_ids = list(adgroup_map.keys())

        if not ag_ids:
            print("⚠️ 네이버 광고그룹 없음")
            return pd.DataFrame(
                columns=["날짜", "캠페인", "그룹", "콘텐츠", "노출", "클릭", "비용"]
            )

        print(f"✅ 네이버 전체 광고그룹 수: {len(ag_ids)}개")

        full_since = SINCE.replace("/", "-")
        full_until = UNTIL.replace("/", "-")

        ag_total_stats = get_stats(
            ag_ids,
            ["salesAmt"],
            full_since,
            full_until
        )

        active_ag_ids = set()
        for s in ag_total_stats:
            if float(s.get("salesAmt", 0) or 0) > 0:
                sid = s.get("id")
                if sid:
                    active_ag_ids.add(sid)

        active_ag_ids = sorted(active_ag_ids)

        if not active_ag_ids:
            print("⚠️ 네이버 비용 발생 광고그룹 없음")
            return pd.DataFrame(
                columns=["날짜", "캠페인", "그룹", "콘텐츠", "노출", "클릭", "비용"]
            )

        print(f"✅ 네이버 활성 광고그룹 수: {len(active_ag_ids)}개")

        kw_map = {}
        for agid in active_ag_ids:
            kws = sa_get("/ncc/keywords", {"nccAdgroupId": agid})
            for kw in kws:
                kwid = kw.get("nccKeywordId")
                if not kwid:
                    continue
                kw_map[kwid] = {
                    "keyword": kw.get("keyword", ""),
                    "agid": agid
                }
            time.sleep(0.05)

        kw_ids = list(kw_map.keys())

        if not kw_ids:
            print("⚠️ 네이버 현재 키워드 없음")
            return pd.DataFrame(
                columns=["날짜", "캠페인", "그룹", "콘텐츠", "노출", "클릭", "비용"]
            )

        print(f"✅ 네이버 현재 키워드 수: {len(kw_ids)}개")

        rows = []
        kw_sum_by_day_ag = {}

        for d in pd.date_range(SINCE, UNTIL):
            d_api = d.strftime("%Y-%m-%d")
            d_sheet = d.strftime("%Y/%m/%d")

            stats = get_stats(
                kw_ids,
                ["impCnt", "clkCnt", "salesAmt"],
                d_api,
                d_api
            )

            for s in stats:
                cost = float(s.get("salesAmt", 0) or 0)
                if cost <= 0:
                    continue

                kwid = s.get("id")
                kw_info = kw_map.get(kwid)
                if not kw_info:
                    continue

                agid = kw_info["agid"]
                imp = int(float(s.get("impCnt", 0) or 0))
                clk = int(float(s.get("clkCnt", 0) or 0))

                rows.append([
                    d_sheet,
                    adgroup_map.get(agid, ""),
                    "" if "kdtbc" in adgroup_map.get(agid, "").lower() else "",
                    kw_info["keyword"],
                    imp,
                    clk,
                    cost
                ])

                key = (d_sheet, agid)
                if key not in kw_sum_by_day_ag:
                    kw_sum_by_day_ag[key] = {
                        "impCnt": 0,
                        "clkCnt": 0,
                        "salesAmt": 0
                    }

                kw_sum_by_day_ag[key]["impCnt"] += imp
                kw_sum_by_day_ag[key]["clkCnt"] += clk
                kw_sum_by_day_ag[key]["salesAmt"] += cost

        base_df = pd.DataFrame(
            rows,
            columns=["날짜", "캠페인", "그룹", "콘텐츠", "노출", "클릭", "비용"]
        )

        print(f"✅ 네이버 기본 키워드 수집 완료: {len(base_df)}행")
        print(f"✅ 네이버 기본 키워드 비용 합계: {base_df['비용'].sum():,.0f}")

        recon_rows = []
        print(f"🔎 네이버 전체 기간 정합성 보정 시작: {full_since} ~ {full_until}")

        for d in pd.date_range(SINCE, UNTIL):
            d_api = d.strftime("%Y-%m-%d")
            d_sheet = d.strftime("%Y/%m/%d")

            ag_daily_stats = get_stats(
                active_ag_ids,
                ["impCnt", "clkCnt", "salesAmt"],
                d_api,
                d_api
            )

            for s in ag_daily_stats:
                agid = s.get("id")
                if not agid:
                    continue

                ag_cost = float(s.get("salesAmt", 0) or 0)
                if ag_cost <= 0:
                    continue

                ag_imp = int(float(s.get("impCnt", 0) or 0))
                ag_clk = int(float(s.get("clkCnt", 0) or 0))

                kw_sum = kw_sum_by_day_ag.get(
                    (d_sheet, agid),
                    {
                        "impCnt": 0,
                        "clkCnt": 0,
                        "salesAmt": 0
                    }
                )

                diff_cost = round(ag_cost - kw_sum["salesAmt"], 0)
                diff_imp = max(ag_imp - kw_sum["impCnt"], 0)
                diff_clk = max(ag_clk - kw_sum["clkCnt"], 0)

                if abs(diff_cost) >= 1:
                    recon_rows.append([
                        d_sheet,
                        adgroup_map.get(agid, ""),
                        "",
                        "[삭제키워드_보정]",
                        diff_imp,
                        diff_clk,
                        diff_cost
                    ])

        if recon_rows:
            recon_df = pd.DataFrame(
                recon_rows,
                columns=["날짜", "캠페인", "그룹", "콘텐츠", "노출", "클릭", "비용"]
            )
            final_df = pd.concat([base_df, recon_df], ignore_index=True)
            print(f"✅ 네이버 삭제키워드 보정 추가: {len(recon_df)}행")
            print(f"✅ 네이버 삭제키워드 보정 비용 합계: {recon_df['비용'].sum():,.0f}")
        else:
            final_df = base_df
            print("⚠️ 네이버 삭제키워드 보정행 없음")

        if final_df.empty:
            print("⚠️ 네이버 최종 DataFrame 비어 있음")
            return final_df

        final_df["비용"] = final_df["비용"].round(0)

        ag_expected_total = 0
        for d in pd.date_range(SINCE, UNTIL):
            d_api = d.strftime("%Y-%m-%d")
            ag_daily_stats = get_stats(
                active_ag_ids,
                ["salesAmt"],
                d_api,
                d_api
            )
            for s in ag_daily_stats:
                ag_expected_total += float(s.get("salesAmt", 0) or 0)

        ag_expected_total = round(ag_expected_total, 0)
        final_total = round(final_df["비용"].sum(), 0)
        diff_total = ag_expected_total - final_total

        print("✅ 네이버 SA 최종 수집 완료")
        print(f" - 차이: {diff_total:,.0f}")

        if abs(diff_total) >= 1:
            print(f"⚠️ 네이버 비용 정합성 차이 발생: {diff_total:,.0f}")
            send_slack_message(
                f"⚠️ 네이버 SA 비용 정합성 차이 발생\n"
                f"차이: {diff_total:,.0f}"
            )

        return final_df

    except Exception as e:
        print(f"❌ 네이버 수집 실패: {e}")
        send_slack_message(f"❌ 네이버 SA 수집 실패\n에러: {e}")
        return pd.DataFrame(columns=["날짜", "캠페인", "그룹", "콘텐츠", "노출", "클릭", "비용"])

def fetch_google():
    print("🚀 구글 Ads 수집 중 (gm 수집 허용, mtp 제외, 삭제키워드 보정 포함)...")
    try:
        VAT = 1.1; config = {"developer_token": KEYS["GOOGLE"]["developer_token"], "client_id": KEYS["GOOGLE"]["client_id"], "client_secret": KEYS["GOOGLE"]["client_secret"], "refresh_token": KEYS["GOOGLE"]["refresh_token"], "login_customer_id": KEYS["GOOGLE"]["login_customer_id"], "use_proto_plus": True}
        client = GoogleAdsClient.load_from_dict(config); ga_service = client.get_service("GoogleAdsService")
        def run_gaql(query, max_retry=5):
            # 💡 일시 오류 시 대기 후 재시도: 10s → 20s → 40s → 80s (권한·쿼리 오류는 즉시 중단)
            for attempt in range(1, max_retry + 1):
                try:
                    out = []; stream = ga_service.search_stream(customer_id=KEYS["GOOGLE"]["customer_id"], query=query)
                    for batch in stream: out.extend(batch.results)
                    return out
                except Exception as e:
                    code = ""
                    if isinstance(e, GoogleAdsException):
                        code = e.error.code().name
                        e = RuntimeError(f"{code}: " + " / ".join(x.message for x in e.failure.errors))
                    if code in ("UNAUTHENTICATED", "PERMISSION_DENIED", "INVALID_ARGUMENT", "NOT_FOUND"):
                        raise e
                    if attempt == max_retry:
                        raise RuntimeError(f"재시도 {max_retry - 1}회 후에도 실패: {e}")
                    wait = 5 * (2 ** attempt)
                    print(f"⚠️ 구글 Ads API 실패({e}) → {wait}초 후 재시도 {attempt}/{max_retry - 1}")
                    time.sleep(wait)
        rows = []
        q_since, q_until = SINCE.replace("/","-"), UNTIL.replace("/","-")

        # 1. 검색광고 키워드 단위 수집
        kw_sum_by_day_ag = {}
        q_kw = f"SELECT segments.date, campaign.name, ad_group.name, ad_group_criterion.keyword.text, metrics.impressions, metrics.clicks, metrics.cost_micros FROM keyword_view WHERE segments.date BETWEEN '{q_since}' AND '{q_until}' AND metrics.cost_micros > 0 AND campaign.advertising_channel_type = 'SEARCH' AND campaign.name NOT LIKE '%kdtall%' AND campaign.name NOT LIKE '%mtp%' AND campaign.name NOT LIKE '%kdtbejv29_google_pmax_conversion_2610_new%' AND campaign.name NOT LIKE '%kdtbejv29_google_demandgen_conversion_2610_new%'"
        for r in run_gaql(q_kw):
            camp_name, group_name = r.campaign.name, r.ad_group.name
            if camp_name == "kdtbejv23_google_search_2601_new_v2" and group_name == "new_v2_1834_pcmo":
                group_name = "new_v2_4_developer_1834_pcmo"
            d_sheet = str(r.segments.date).replace("-","/")
            cost = r.metrics.cost_micros / 1000000.0
            rows.append([d_sheet, camp_name, group_name, r.ad_group_criterion.keyword.text, int(r.metrics.impressions), int(r.metrics.clicks), cost*VAT])
            key = (d_sheet, camp_name, group_name)
            if key not in kw_sum_by_day_ag:
                kw_sum_by_day_ag[key] = {"impCnt": 0, "clkCnt": 0, "cost": 0}
            kw_sum_by_day_ag[key]["impCnt"] += int(r.metrics.impressions)
            kw_sum_by_day_ag[key]["clkCnt"] += int(r.metrics.clicks)
            kw_sum_by_day_ag[key]["cost"] += cost

        # 💡 2. 검색광고 그룹 단위 총액과 대조해서 삭제/변경된 키워드 등 누락 비용 보정
        #    keyword_view는 삭제되었거나 매치타입이 바뀐(=내부적으로 삭제+재생성되는) 키워드의 비용을 누락시키는 경우가 있어,
        #    ad_group 리소스 기준 실제 총액과 차이가 날 수 있음
        recon_count = 0
        recon_cost_total = 0
        q_ag = f"SELECT segments.date, campaign.name, ad_group.name, metrics.impressions, metrics.clicks, metrics.cost_micros FROM ad_group WHERE segments.date BETWEEN '{q_since}' AND '{q_until}' AND metrics.cost_micros > 0 AND campaign.advertising_channel_type = 'SEARCH' AND campaign.name NOT LIKE '%kdtall%' AND campaign.name NOT LIKE '%mtp%' AND campaign.name NOT LIKE '%kdtbejv29_google_pmax_conversion_2610_new%' AND campaign.name NOT LIKE '%kdtbejv29_google_demandgen_conversion_2610_new%'"
        for r in run_gaql(q_ag):
            d_sheet = str(r.segments.date).replace("-","/")
            key = (d_sheet, r.campaign.name, r.ad_group.name)
            ag_cost = r.metrics.cost_micros / 1000000.0
            ag_imp, ag_clk = int(r.metrics.impressions), int(r.metrics.clicks)
            kw_sum = kw_sum_by_day_ag.get(key, {"impCnt": 0, "clkCnt": 0, "cost": 0})

            diff_cost = round(ag_cost - kw_sum["cost"], 0)
            diff_imp = max(ag_imp - kw_sum["impCnt"], 0)
            diff_clk = max(ag_clk - kw_sum["clkCnt"], 0)

            if abs(diff_cost) >= 1:
                rows.append([d_sheet, r.campaign.name, r.ad_group.name, "[삭제키워드_보정]", diff_imp, diff_clk, diff_cost*VAT])
                recon_count += 1
                recon_cost_total += diff_cost

        if recon_count:
            print(f"✅ 구글 SA 삭제키워드 보정: {recon_count}건, 보정 비용 합계(VAT 미포함): {recon_cost_total:,.0f}")

        # 3. 디스플레이/동영상 광고 수집
        q_ad = f"SELECT segments.date, campaign.name, ad_group.name, ad_group_ad.ad.name, ad_group_ad.ad.id, metrics.impressions, metrics.clicks, metrics.cost_micros FROM ad_group_ad WHERE segments.date BETWEEN '{q_since}' AND '{q_until}' AND metrics.cost_micros > 0 AND campaign.advertising_channel_type NOT IN ('SEARCH', 'PERFORMANCE_MAX') AND campaign.name NOT LIKE '%mtp%' AND campaign.name NOT LIKE '%kdtbejv29_google_pmax_conversion_2610_new%' AND campaign.name NOT LIKE '%kdtbejv29_google_demandgen_conversion_2610_new%'"
        for r in run_gaql(q_ad):
            content = r.ad_group_ad.ad.name.strip() if getattr(r.ad_group_ad.ad, "name", None) else f"ad_{r.ad_group_ad.ad.id}"
            rows.append([str(r.segments.date).replace("-","/"), r.campaign.name, r.ad_group.name, content, int(r.metrics.impressions), int(r.metrics.clicks), (r.metrics.cost_micros/1000000.0)*VAT])

        # 4. 실적 최대화 광고 수집 (✅ bejv29 pmax 제외 조건 추가)
        q_pmax = f"SELECT segments.date, campaign.name, metrics.impressions, metrics.clicks, metrics.cost_micros FROM campaign WHERE segments.date BETWEEN '{q_since}' AND '{q_until}' AND metrics.cost_micros > 0 AND campaign.advertising_channel_type = 'PERFORMANCE_MAX' AND campaign.name NOT LIKE '%mtp%' AND campaign.name NOT LIKE '%kdtbejv29_google_pmax_conversion_2610_new%'"
        for r in run_gaql(q_pmax):
            rows.append([str(r.segments.date).replace("-","/"), r.campaign.name, "PMax", "PMax", int(r.metrics.impressions), int(r.metrics.clicks), (r.metrics.cost_micros/1000000.0)*VAT])

        return pd.DataFrame(rows, columns=["날짜","캠페인","그룹","콘텐츠","노출","클릭","비용"])
    except Exception as e:
        print(f"❌ 구글 수집 실패: {e}")
        send_slack_message(f"❌ 구글 Ads 수집 실패\n에러: {e}")
        return pd.DataFrame()

def fetch_meta():
    print("🚀 메타 Ads 수집 중 (소재명 보정)...")
    try:
        url = f"https://graph.facebook.com/{KEYS['META']['API_VER']}/{KEYS['META']['AD_ACCOUNT_ID']}/insights"
        params = {"access_token": KEYS["META"]["TOKEN"], "level": "ad", "time_increment": 1, "time_range": json.dumps({"since": SINCE.replace("/","-"), "until": UNTIL.replace("/","-")}), "fields": "date_start,campaign_name,adset_name,ad_name,impressions,clicks,spend", "limit": 5000}
        r = api_get_json(url, "메타 API", params=params)
        data = []
        for x in r.get("data", []):
            camp_name, ad_name = x.get("campaign_name", ""), x.get("ad_name", "")
            if camp_name == "kdtcld06_meta_da_conversion_2602_new" and ad_name in ["ad13_v_human_c3_jobcare", "ad14_v_human_c1_bootcamp"]:
                ad_name = "'+" + ad_name
            data.append([x["date_start"].replace("-","/"), camp_name, x.get("adset_name", ""), ad_name, int(x.get("impressions", 0)), int(x.get("clicks", 0)), float(x.get("spend", 0))])

        df = pd.DataFrame(data, columns=["날짜","캠페인","그룹","콘텐츠","노출","클릭","비용"])
        print(f"✅ 메타 수집 완료: {len(df)}행")
        return df
    except Exception as e:
        print(f"❌ 메타 수집 실패: {e}")
        send_slack_message(f"❌ 메타 Ads 수집 실패\n에러: {e}")
        return pd.DataFrame()

def fetch_tiktok():
    print(f"🚀 틱톡 Ads 수집 및 소재명 매핑 중... ({SINCE} ~ {UNTIL})")
    try:
        headers = {"Access-Token": KEYS["TIKTOK"]["TOKEN"]}
        adv_id = KEYS["TIKTOK"]["AD_ACCOUNT_ID"]

        map_url = "https://business-api.tiktok.com/open_api/v1.3/ad/get/"
        map_params = {"advertiser_id": adv_id, "page_size": 1000, "fields": json.dumps(["ad_id", "ad_name", "campaign_name", "adgroup_name"])}
        map_res = api_get_json(map_url, "틱톡 소재 목록 API", params=map_params, headers=headers)

        ad_map = {}
        for item in map_res.get("data", {}).get("list", []):
            ad_id = str(item["ad_id"])
            ad_map[ad_id] = {"campaign_name": item.get("campaign_name", "N/A"), "adgroup_name": item.get("adgroup_name", "N/A"), "ad_name": item.get("ad_name", "N/A")}

        report_url = "https://business-api.tiktok.com/open_api/v1.3/report/integrated/get/"
        report_params = {"advertiser_id": adv_id, "report_type": "BASIC", "data_level": "AUCTION_AD", "dimensions": json.dumps(["ad_id", "stat_time_day"]), "metrics": json.dumps(["spend", "impressions", "clicks"]), "start_date": SINCE.replace("/","-"), "end_date": UNTIL.replace("/","-"), "page_size": 1000}
        r = api_get_json(report_url, "틱톡 리포트 API", params=report_params, headers=headers)

        rows = []
        for item in r.get("data", {}).get("list", []):
            m = item.get("metrics", {})
            d = item.get("dimensions", {})
            impressions = int(m.get("impressions", 0))
            if impressions <= 0:
                continue

            ad_id = str(d.get("ad_id"))
            raw_date = d.get("stat_time_day", "")
            try:
                clean_date = datetime.strptime(raw_date[:10], "%Y-%m-%d").strftime("%Y/%m/%d")
            except:
                clean_date = raw_date.replace("-", "/")

            names = ad_map.get(ad_id, {"campaign_name": "N/A", "adgroup_name": "N/A", "ad_name": ad_id})
            rows.append([clean_date, names["campaign_name"], names["adgroup_name"], names["ad_name"], impressions, int(m.get("clicks", 0)), float(m.get("spend", 0))])

        df = pd.DataFrame(rows, columns=["날짜", "캠페인", "그룹", "콘텐츠", "노출", "클릭", "비용"])
        print(f"✅ 틱톡 수집 완료: {len(df)}행")
        return df
    except Exception as e:
        print(f"❌ 틱톡 수집 실패: {e}")
        send_slack_message(f"❌ 틱톡 Ads 수집 실패\n에러: {e}")
        return pd.DataFrame()

def fetch_kakao():
    print(f"🚀 카카오모먼트 수집 중 (디스플레이+비즈보드만)... ({SINCE} ~ {UNTIL})")
    BASE_URL = "https://apis.moment.kakao.com/openapi/v4"
    HEADERS = {"Authorization": f"Bearer {KEYS['KAKAO']['BUSINESS_TOKEN']}", "adAccountId": KEYS["KAKAO"]["AD_ACCOUNT_ID"]}
    DELAY = 0.5
    ALLOWED_CAMPAIGN_TYPES = {"DISPLAY", "TALK_BIZ_BOARD"}
    name_cache = {}

    def _get(path, params, max_retry=5):
        for attempt in range(1, max_retry + 1):
            r = requests.get(f"{BASE_URL}{path}", headers=HEADERS, params=params)
            data = r.json()
            if data.get("msg") == "KakaoMomentException":
                extras = data.get("extras", {})
                if "허용된 API 요청을 초과" in extras.get("message", ""):
                    time.sleep(3 * attempt); continue
                raise RuntimeError(f"카카오 API 에러: {data}")
            time.sleep(DELAY)
            return data
        raise RuntimeError(f"재시도 초과: {path}")

    def _lookup_name(entity, entity_id):
        key = (entity, entity_id)
        if key in name_cache: return name_cache[key]
        try:
            data = _get(f"/{entity}/{entity_id}", {})
            name = data.get("name", str(entity_id)) if "name" in data else f"(삭제됨) {entity_id}"
        except RuntimeError:
            name = f"(삭제됨) {entity_id}"
        name_cache[key] = name
        return name

    def _get_campaign_info(campaign_id):
        key = ("campaign_info", campaign_id)
        if key in name_cache: return name_cache[key]
        try:
            data = _get(f"/campaigns/{campaign_id}", {})
            info = {"name": data.get("name", str(campaign_id)), "type": data.get("campaignTypeGoal", {}).get("campaignType", "")}
        except RuntimeError:
            info = {"name": f"(삭제됨) {campaign_id}", "type": ""}
        name_cache[key] = info
        return info

    try:
        rows = []
        # 당일 데이터는 조회 불가 -> 어제까지만 (월초라 조회 범위가 없으면 빈 DataFrame 반환)
        kakao_until = today - timedelta(days=1)
        kakao_since = today.replace(day=1)
        if kakao_since > kakao_until:
            print("ℹ️ 카카오모먼트: 조회 가능한 기간 없음 (월초)")
            return pd.DataFrame(columns=["날짜", "캠페인", "그룹", "콘텐츠", "노출", "클릭", "비용"])

        date_params = {"start": kakao_since.strftime("%Y%m%d"), "end": kakao_until.strftime("%Y%m%d"), "timeUnit": "DAY", "metricsGroup": "BASIC"}

        camp_report = _get("/adAccounts/report", {**date_params, "level": "CAMPAIGN"})
        campaign_ids = sorted({d["dimensions"]["campaign_id"] for d in camp_report.get("data", [])})

        for campaign_id in campaign_ids:
            info = _get_campaign_info(campaign_id)
            if info["type"] not in ALLOWED_CAMPAIGN_TYPES:
                continue
            campaign_name = info["name"]

            group_report = _get("/campaigns/report", {**date_params, "campaignId": [campaign_id], "level": "AD_GROUP"})
            adgroup_ids = sorted({d["dimensions"]["ad_group_id"] for d in group_report.get("data", []) if "ad_group_id" in d.get("dimensions", {})})

            for adgroup_id in adgroup_ids:
                adgroup_name = _lookup_name("adGroups", adgroup_id)
                creative_report = _get("/adGroups/report", {**date_params, "adGroupId": [adgroup_id], "level": "CREATIVE"})

                for d in creative_report.get("data", []):
                    m = d["metrics"]
                    if int(m.get("imp", 0)) <= 0:
                        continue
                    creative_id = d["dimensions"].get("creative_id")
                    creative_name = _lookup_name("creatives", creative_id) if creative_id else ""
                    rows.append([d["start"].replace("-","/"), campaign_name, adgroup_name, creative_name, m.get("imp", 0), m.get("click", 0), m.get("cost", 0)])

        return pd.DataFrame(rows, columns=["날짜", "캠페인", "그룹", "콘텐츠", "노출", "클릭", "비용"])
    except Exception as e:
        print(f"❌ 카카오 수집 실패: {e}")
        send_slack_message(f"❌ 카카오모먼트 수집 실패\n에러: {e}")
        return pd.DataFrame(columns=["날짜", "캠페인", "그룹", "콘텐츠", "노출", "클릭", "비용"])

# ==========================================
# 3. 메인 실행부
# ==========================================
def main():
    fetch_list = [fetch_naver, fetch_google, fetch_meta, fetch_tiktok] + ([fetch_kakao] if ENABLE_KAKAO else [])

    all_dfs = []
    for f in fetch_list:
        try:
            df = f()
            if not df.empty: all_dfs.append(df)
        except Exception as e:
            print(f"⚠️ 매체 수집 실패: {e}")
            FAILED.append(str(e))

    # 💡 마감 실행에서 한 매체라도 실패하면 시트를 건드리지 않음 (그 매체의 12월 데이터가 빠진 채 끝나는 것 방지)
    if CLOSING and FAILED:
        return print("❌ 마감 실행 중 수집 실패. 시트의 기존 12월 데이터를 그대로 둡니다.")

    if not all_dfs: return print("❌ 수집된 데이터 없음.")

    final_df = pd.concat(all_dfs, ignore_index=True)
    final_df["비용"] = final_df["비용"].round(0).astype(int)

    creds = Credentials.from_service_account_info(json.loads(os.environ["GOOGLE_SERVICE_ACCOUNT_JSON"]), scopes=["https://www.googleapis.com/auth/spreadsheets"])
    gc = gspread.authorize(creds)

    try:
        sh = sheets_retry(lambda: gc.open_by_key(SPREADSHEET_ID), "시트 열기")
        ws = sheets_retry(lambda: sh.worksheet(TARGET_SHEET_NAME), "탭 열기")
        LIMIT_ROW = 5000

        data_to_write = final_df.values.tolist()
        if len(data_to_write) > (LIMIT_ROW - 1):
            print(f"⚠️ {len(data_to_write)}행 중 {LIMIT_ROW - 1}행까지만 반영됩니다 (초과분 잘림).")
            data_to_write = data_to_write[:LIMIT_ROW - 1]

        if data_to_write:
            # 💡 먼저 새 데이터를 덮어쓰고, 그 아래 남은 이전 행만 지움 (중간 실패 시 시트가 빈 상태로 남지 않도록)
            sheets_retry(lambda: ws.update(range_name="E2", values=data_to_write, value_input_option='USER_ENTERED'), "데이터 쓰기")
            last_row = len(data_to_write) + 1
            if last_row < LIMIT_ROW:
                sheets_retry(lambda: ws.batch_clear([f"E{last_row + 1}:K{LIMIT_ROW}"]), "잔여 행 정리")
            print(f"✅ 안전 업데이트 완료! {len(data_to_write)}행 반영.")

            # 💡 GitHub 자체 스케줄(schedule)은 지연되어 8~9시에 걸릴 수 있으므로 슬랙 발송 제외 (cron-job.org/수동 실행만 발송)
            if now_kst.hour in [8, 9] and os.environ.get("GITHUB_EVENT_NAME") != "schedule":
                now_str = now_kst.strftime('%Y-%m-%d %H:%M')
                msg = (
                    f"*[마케팅 대시보드 업데이트 알림]*\n"
                    f"안녕하세요, 금일 KDT 부트캠프 대시보드 업데이트 완료되었습니다.\n"
                    f"매체 통합 데이터 확인 및 오류 체크 부탁드립니다! @최예림\n\n"
                    f"좋은 하루 되세요! ☀️\n\n"
                    f"• *성공여부*: 정상 ✅ (대행사 데이터 제외{' / 카카오모먼트 포함' if ENABLE_KAKAO else ''})\n"
                    f"• *완료시간*: {now_str}\n"
                    f"• *반영행수*: {len(data_to_write)}행\n\n"
                    f"👉 <https://lookerstudio.google.com/u/0/reporting/ddd5366d-25fa-4aea-93ff-82b0f0c24450/page/p_wxro0jirzd|NEW DASHBOARD 2026 1.5ver>"
                )
                send_slack_message(msg)
            else:
                print(f"ℹ️ 슬랙 생략 ({now_kst.hour}시 / 실행 방식: {os.environ.get('GITHUB_EVENT_NAME', 'unknown')})")

    except Exception as e:
        print(f"❌ 시트 업데이트 실패: {e}")
        send_slack_message(f"❌ 대시보드 업데이트 실패 (재시도 후에도 실패)\n에러: {e}")

if __name__ == "__main__":
    # 💡 2026 시트 업데이트는 2026-12-28부터 슬랙을 보내지 않음 (완료·실패 모두)
    #    2027 적재(main_bq_2027.py)는 이 파일을 불러와 쓰므로 영향 없이 실패 알림을 보냄
    def send_slack_message(message):
        print(f"[슬랙 생략] {message}")
        if message.startswith("❌"):
            FAILED.append(message)

    if today > LAST_DAY_2026 + timedelta(days=1):
        # 💡 그대로 실행하면 1월 데이터가 시트의 12월 데이터를 덮어쓰므로 아무것도 하지 않음
        print(f"⏹️ 2026 시트 업데이트는 {LAST_DAY_2026}까지입니다. 시트를 변경하지 않고 종료합니다.")
    else:
        if today > LAST_DAY_2026:
            # 💡 2027-01-01 하루만: 12/31 하루치를 끝까지 채우는 마감 실행 (12월만 수집)
            CLOSING = True
            SINCE, UNTIL = "2026/12/01", "2026/12/31"
            print(f"🏁 2026 마감 실행 ({SINCE} ~ {UNTIL})")
        main()
        if CLOSING and FAILED:
            raise SystemExit(1)
