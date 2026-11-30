"""The API client, tested against the real API running in-process."""
import pandas as pd
import pytest
from api.main import create_app
from api.settings import Settings
from app.client import ApiError, AuditorClient
from fastapi.testclient import TestClient


@pytest.fixture
def client():
    api = TestClient(create_app(Settings(max_rows=10_000)))
    return AuditorClient("http://testserver", session=api)


@pytest.fixture
def content(raw):
    return raw.to_csv(index=False).encode()


def test_health_and_model_info(client):
    assert client.health()["status"] == "ok"
    assert client.model_info()["defaults"]["flag_rate"] == 0.05


def test_detect_columns(client, content):
    out = client.detect_columns("x.csv", content)
    assert out["detected"]["amount"] == "Amount" and out["total_rows"] == 3000


def test_score_then_change_sensitivity_then_report(client, content):
    first = client.score("x.csv", content, flag_rate=0.05, limit=50)
    assert first["flagged_count"] == 150 and first["rows_returned"] == 50
    again = client.get_run(first["run_id"], 0.02, limit=10)
    assert again["flagged_count"] == 60 and len(again["rows"]) == 10
    report = pd.read_csv(pd.io.common.BytesIO(client.report(first["run_id"], 0.02, flagged_only=True)))
    assert len(report) == 60


def test_overrides_are_sent(client, raw):
    renamed = raw.rename(columns={"Amount": "Total Spend"}).to_csv(index=False).encode()
    out = client.score("x.csv", renamed, columns={"amount": "Total Spend"})
    assert out["columns"]["amount"] == "Total Spend"


def test_score_one_transaction(client, content):
    run = client.score("x.csv", content)
    out = client.score_transaction(run["run_id"], 9000, "2025-03-05T14:30:00", category="groceries")
    assert out["would_be_flagged"] is True


def test_api_errors_become_readable_messages(client, raw):
    with pytest.raises(ApiError) as err:
        client.score("x.csv", raw.head(50).to_csv(index=False).encode())       # too few rows
    assert err.value.status == 422 and "at least" in err.value.detail
    with pytest.raises(ApiError) as err:
        client.get_run("nope", 0.05)
    assert err.value.status == 404
    with pytest.raises(ApiError) as err:
        client.get_run("nope", 0.5)                        # validation errors arrive as a list
    assert err.value.status == 422 and "flag_rate" in err.value.detail


def test_unreachable_api_gives_a_clear_message():
    with pytest.raises(ApiError) as err:
        AuditorClient("http://127.0.0.1:9", timeout=1).health()
    assert err.value.status == 0 and "Cannot reach the API" in err.value.detail