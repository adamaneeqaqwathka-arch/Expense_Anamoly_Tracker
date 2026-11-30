import io
import json

import pandas as pd
import pytest
from api.main import create_app
from api.settings import Settings
from api.store import Run, RunStore
from fastapi.testclient import TestClient


def csv_bytes(df: pd.DataFrame) -> bytes:
    return df.to_csv(index=False).encode()


@pytest.fixture
def client():
    return TestClient(create_app(Settings(max_upload_mb=5, max_rows=10_000, max_runs=3)))


@pytest.fixture
def upload(raw):
    return {"file": ("expenses.csv", csv_bytes(raw), "text/csv")}


@pytest.fixture
def scored(client, upload):
    response = client.post("/score", files=upload)
    assert response.status_code == 200, response.text
    return response.json()


# ---------------------------------------------------------------- status routes
def test_health(client):
    assert client.get("/health").json()["status"] == "ok"


def test_model_info_lists_defaults_limits_and_roles(client):
    info = client.get("/model/info").json()
    assert info["defaults"]["flag_rate"] == 0.05 and info["defaults"]["max_flag_rate"] == 0.10
    assert info["limits"]["max_upload_mb"] == 5
    assert info["roles"]["required"] == ["amount", "date"]


# ---------------------------------------------------------------- column detection
def test_detect_columns(client, upload):
    out = client.post("/columns/detect", files=upload).json()
    assert out["detected"]["amount"] == "Amount" and out["detected"]["date"] == "Transaction Date"
    assert out["total_rows"] == 3000 and len(out["preview"]) == 5 and "Category" in out["columns"]


# ---------------------------------------------------------------- scoring
def test_score_happy_path(scored, anomaly_rows):
    assert scored["total_rows"] == 3000
    assert scored["flagged_count"] == round(0.05 * 3000)
    assert scored["rows_returned"] == 200 and len(scored["rows"]) == 200
    scores = [r["anomaly_score"] for r in scored["rows"]]
    assert scores == sorted(scores, reverse=True)
    assert scored["rows"][0]["rank"] == 1 and scored["rows"][0]["flagged"] is True
    assert scored["columns"]["amount"] == "Amount"
    assert scored["summary"]["clusters"] >= 2
    caught = {r["source_row"] for r in scored["rows"][:150]} & anomaly_rows
    assert len(caught) / len(anomaly_rows) >= 0.75


def test_charts_are_included(scored):
    charts = scored["charts"]
    assert len(charts["score_histogram"]["counts"]) == 30
    assert sum(charts["score_histogram"]["counts"]) == 3000
    assert charts["flagged_by_category"] and charts["flagged_by_month"]
    assert sum(item["flagged"] for item in charts["flagged_by_month"]) == scored["flagged_count"]


def test_flag_rate_and_limit_are_respected(client, upload):
    out = client.post("/score", files=upload, data={"flag_rate": "0.02", "limit": "10"}).json()
    assert out["flagged_count"] == 60 and out["rows_returned"] == 10


def test_column_overrides(client, raw):
    renamed = raw.rename(columns={"Amount": "Total Spend"})
    files = {"file": ("x.csv", csv_bytes(renamed), "text/csv")}
    out = client.post("/score", files=files, data={"columns": json.dumps({"amount": "Total Spend"})})
    assert out.status_code == 200 and out.json()["columns"]["amount"] == "Total Spend"


def test_response_is_valid_json_with_no_missing_numbers(scored):
    json.dumps(scored, allow_nan=False)


# ---------------------------------------------------------------- bad input
@pytest.mark.parametrize("rate", ["0", "0.5", "-1", "abc"])
def test_flag_rate_out_of_range_is_rejected(client, upload, rate):
    assert client.post("/score", files=upload, data={"flag_rate": rate}).status_code == 422


def test_non_csv_is_rejected(client):
    response = client.post("/score", files={"file": ("notes.txt", b"hello", "text/plain")})
    assert response.status_code == 400 and "csv" in response.json()["detail"].lower()


def test_unreadable_csv_is_rejected(client):
    response = client.post("/score", files={"file": ("empty.csv", b"", "text/csv")})
    assert response.status_code == 400


def test_too_large_file_is_rejected(raw):
    tiny = TestClient(create_app(Settings(max_upload_mb=0)))
    response = tiny.post("/score", files={"file": ("x.csv", csv_bytes(raw), "text/csv")})
    assert response.status_code == 413


def test_too_many_rows_is_rejected(raw):
    small = TestClient(create_app(Settings(max_rows=100)))
    response = small.post("/score", files={"file": ("x.csv", csv_bytes(raw), "text/csv")})
    assert response.status_code == 413


def test_too_few_rows_gives_a_clear_message(client, raw):
    files = {"file": ("x.csv", csv_bytes(raw.head(50)), "text/csv")}
    response = client.post("/score", files=files)
    assert response.status_code == 422 and "at least" in response.json()["detail"]


def test_missing_required_column(client, raw):
    files = {"file": ("x.csv", csv_bytes(raw.drop(columns=["Amount"])), "text/csv")}
    response = client.post("/score", files=files)
    assert response.status_code == 422 and "amount" in response.json()["detail"]


@pytest.mark.parametrize("bad", ["not json", "[1, 2]"])
def test_bad_column_overrides_json(client, upload, bad):
    assert client.post("/score", files=upload, data={"columns": bad}).status_code == 400


# ---------------------------------------------------------------- runs, slider and report
def test_change_sensitivity_without_uploading_again(client, scored):
    out = client.get(f"/runs/{scored['run_id']}", params={"flag_rate": 0.02, "limit": 5}).json()
    assert out["flagged_count"] == 60 and len(out["rows"]) == 5
    assert out["run_id"] == scored["run_id"]


def test_sensitivity_above_the_limit_is_rejected(client, scored):
    assert client.get(f"/runs/{scored['run_id']}", params={"flag_rate": 0.5}).status_code == 422


def test_unknown_run_is_404(client):
    assert client.get("/runs/doesnotexist").status_code == 404
    assert client.get("/runs/doesnotexist/report.csv").status_code == 404


def test_report_download(client, scored):
    response = client.get(f"/runs/{scored['run_id']}/report.csv", params={"flag_rate": 0.05})
    assert response.headers["content-type"].startswith("text/csv")
    assert "attachment" in response.headers["content-disposition"]
    table = pd.read_csv(io.StringIO(response.text))
    assert len(table) == 3000 and {"rank", "anomaly_score", "flagged", "reason"} <= set(table.columns)
    only = client.get(f"/runs/{scored['run_id']}/report.csv", params={"flagged_only": True}).text
    assert len(pd.read_csv(io.StringIO(only))) == 150


def test_old_runs_are_dropped(raw):
    store = RunStore(max_runs=2)
    for name in "abc":
        store.add(Run(engine=None, table=None, filename=name, run_id=name))
    assert len(store) == 2 and store.get("a") is None and store.get("c") is not None


def test_runs_expire():
    store = RunStore(ttl_seconds=-1)
    store.add(Run(engine=None, table=None, filename="x", run_id="x"))
    assert store.get("x") is None


# ---------------------------------------------------------------- one transaction
def test_a_huge_transaction_is_flagged_with_a_reason(client, scored):
    body = {"run_id": scored["run_id"], "amount": 9000, "date": "2025-03-05T14:30:00",
            "category": "groceries", "merchant": "gro_vendor_1", "card": "7"}
    out = client.post("/score/transaction", json=body).json()
    assert out["would_be_flagged"] is True and out["risk_percentile"] > 95
    assert "amount" in out["reason"]


def test_a_normal_transaction_is_not_flagged(client, scored):
    body = {"run_id": scored["run_id"], "amount": 55, "date": "2025-03-05T14:30:00", "category": "groceries"}
    out = client.post("/score/transaction", json=body).json()
    assert out["would_be_flagged"] is False and out["risk_percentile"] < 95


def test_transaction_validation(client, scored):
    assert client.post("/score/transaction", json={"run_id": scored["run_id"], "amount": -5,
                                                    "date": "2025-03-05T14:30:00"}).status_code == 422
    assert client.post("/score/transaction", json={"run_id": "nope", "amount": 5,
                                                    "date": "2025-03-05T14:30:00"}).status_code == 404