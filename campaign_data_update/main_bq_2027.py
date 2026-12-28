"""
[2027 운영] 매체 데이터 → BigQuery 적재

- main.py의 수집 함수를 그대로 불러와서 사용 (main.py는 수정하지 않음)
- 구글 시트에는 쓰지 않음 (2026 운영 시트 적재는 main.py main()이 담당하고 12/31까지만 돈다)
- 매체별로 "이번 달 기존 행 삭제 → 새로 수집한 행 넣기"를 한 번에 처리 (하루 4회 실행해도 중복 없음)
- 수집 결과가 비어 있는 매체는 삭제하지 않음 (기존 데이터 유지)
- 실패할 때만 슬랙 알림: 수집·적재 모두 4회 재시도(10s → 20s → 40s → 80s) 후에도 실패하면 발송
- 실패가 있으면 실행 결과도 실패(빨간색)로 남김. 나머지 매체 적재는 끝까지 진행
- BigQuery 쓰기 키는 BQ_SERVICE_ACCOUNT_JSON 시크릿 (2027 전용 서비스 계정)
"""
import json
import os
import sys
import time
from datetime import datetime, timezone

import pandas as pd
from google.cloud import bigquery
from google.oauth2 import service_account

import main as m  # 기존 수집 스크립트 (main() 은 실행되지 않음)

FAILURES = []
_send_slack = m.send_slack_message


def alert(message):
    """슬랙 발송 + 실패 기록. main.py의 수집 함수도 이 함수를 통해 알림을 보낸다"""
    _send_slack(message)
    if message.startswith("❌"):
        FAILURES.append(message)
        try:
            # 워크플로의 예비 알림이 같은 실패를 두 번 보내지 않도록 표시
            with open(os.path.join(os.environ.get("RUNNER_TEMP", "."), "slack_failure_sent"), "w") as f:
                f.write("1")
        except OSError as e:
            print(f"⚠️ 알림 표시 파일 저장 실패: {e}")


m.send_slack_message = alert


def with_retry(fn, label, max_retry=5):
    """BigQuery 적재 재시도. 매번 같은 기간을 통째로 교체하므로 다시 해도 중복되지 않는다"""
    for attempt in range(1, max_retry + 1):
        try:
            return fn()
        except Exception as e:
            if attempt == max_retry:
                raise RuntimeError(f"재시도 {max_retry - 1}회 후에도 실패: {e}")
            wait = 5 * (2 ** attempt)
            print(f"⚠️ {label} 실패({e}) → {wait}초 후 재시도 {attempt}/{max_retry - 1}")
            time.sleep(wait)

PROJECT_ID = "ga4-bigquery-377201"
DATASET_ID = "mkt_dashboard_test"  # 기존 테이블 유지 (대시보드 집계 쿼리가 이 테이블을 봄)
TABLE_ID = f"{PROJECT_ID}.{DATASET_ID}.raw_media_api"
STAGE_ID = f"{PROJECT_ID}.{DATASET_ID}._stage_media_api"  # 임시 보관용 테이블

SCHEMA = [
    bigquery.SchemaField("date", "DATE"),
    bigquery.SchemaField("source", "STRING"),
    bigquery.SchemaField("campaign", "STRING"),
    bigquery.SchemaField("ad_group", "STRING"),
    bigquery.SchemaField("content", "STRING"),
    bigquery.SchemaField("impressions", "INT64"),
    bigquery.SchemaField("clicks", "INT64"),
    bigquery.SchemaField("cost", "INT64"),
    bigquery.SchemaField("collected_at", "TIMESTAMP"),
]
COLUMNS = [f.name for f in SCHEMA]

SOURCES = [
    ("naver_sa", m.fetch_naver),
    ("google", m.fetch_google),
    ("meta", m.fetch_meta),
    ("tiktok", m.fetch_tiktok),
]
if m.ENABLE_KAKAO:
    SOURCES.append(("kakao", m.fetch_kakao))


def get_client():
    info = json.loads(os.environ["BQ_SERVICE_ACCOUNT_JSON"])
    creds = service_account.Credentials.from_service_account_info(info)
    print(f"실행 계정: {info.get('client_email')}")
    return bigquery.Client(project=PROJECT_ID, credentials=creds)


def to_bq_frame(df, source, collected_at):
    """main.py 결과(한글 컬럼)를 BigQuery 테이블 형식(영문 컬럼)으로 변환"""
    out = pd.DataFrame(index=df.index)
    out["date"] = pd.to_datetime(
        df["날짜"].astype(str), format="%Y/%m/%d", errors="coerce"
    ).dt.date
    out["source"] = source
    out["campaign"] = df["캠페인"].fillna("").astype(str)
    out["ad_group"] = df["그룹"].fillna("").astype(str)
    # 시트 수식 방지용으로 붙인 맨 앞 작은따옴표(')만 제거  예: '+ad13 → +ad13
    out["content"] = (
        df["콘텐츠"].fillna("").astype(str).str.replace(r"^'", "", regex=True)
    )
    for src, dst in [("노출", "impressions"), ("클릭", "clicks"), ("비용", "cost")]:
        out[dst] = (
            pd.to_numeric(df[src], errors="coerce").fillna(0).round(0).astype("int64")
        )
    out["collected_at"] = collected_at

    bad = out["date"].isna()
    if bad.any():
        print(f"⚠️ {source}: 날짜를 읽지 못한 {int(bad.sum())}행 제외")
    return out[~bad][COLUMNS]


def replace_source(client, frame, source, since, until):
    """임시 테이블에 올린 뒤, 해당 매체·기간 행을 한 번에 교체"""
    load_cfg = bigquery.LoadJobConfig(schema=SCHEMA, write_disposition="WRITE_TRUNCATE")
    client.load_table_from_dataframe(frame, STAGE_ID, job_config=load_cfg).result()

    cols = ", ".join(COLUMNS)
    sql = f"""
    BEGIN TRANSACTION;

    DELETE FROM `{TABLE_ID}`
    WHERE source = '{source}'
      AND date BETWEEN DATE '{since.isoformat()}' AND DATE '{until.isoformat()}';

    INSERT INTO `{TABLE_ID}` ({cols})
    SELECT {cols} FROM `{STAGE_ID}`;

    COMMIT TRANSACTION;
    """
    client.query(sql).result()


def main():
    client = get_client()
    since = datetime.strptime(m.SINCE, "%Y/%m/%d").date()
    until = datetime.strptime(m.UNTIL, "%Y/%m/%d").date()
    collected_at = datetime.now(timezone.utc)
    print(f"적재 기간: {since} ~ {until}")

    results = []
    for source, fetch in SOURCES:
        try:
            df = fetch()
        except Exception as e:
            print(f"❌ {source} 수집 오류: {e}")
            alert(f"❌ {source} 수집 실패\n에러: {e}")
            results.append((source, "수집 실패", 0, 0))
            continue

        if df is None or df.empty:
            print(f"⚠️ {source}: 수집 결과 없음 → BigQuery 기존 데이터 유지")
            results.append((source, "건너뜀(빈 결과)", 0, 0))
            continue

        frame = pd.DataFrame()
        try:
            frame = to_bq_frame(df, source, collected_at)
            with_retry(lambda: replace_source(client, frame, source, since, until), f"{source} BigQuery 적재")
            results.append((source, "적재 완료", len(frame), int(frame["cost"].sum())))
        except Exception as e:
            print(f"❌ {source} 적재 오류: {e}")
            alert(f"❌ {source} BigQuery 적재 실패\n에러: {e}")
            results.append((source, "적재 실패", len(frame), 0))

    print("\n========== 결과 요약 ==========")
    for source, status, rows, cost in results:
        print(f"{source:10s} | {status:12s} | {rows:6,d}행 | 비용 {cost:,d}")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"❌ 2027 매체 데이터 적재 중단: {e}")
        alert(f"❌ 2027 매체 데이터 적재 실패\n에러: {e}")
    if FAILURES:
        sys.exit(1)
