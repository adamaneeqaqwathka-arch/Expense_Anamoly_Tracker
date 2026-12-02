"""Step 5: the website is served by the API, with security headers, and does not shadow the API routes."""
from __future__ import annotations

import re
from pathlib import Path

import pandas as pd
import pytest
from api.main import CSP, create_app
from api.settings import Settings
from fastapi.testclient import TestClient

WEB = Path(__file__).resolve().parent.parent / "web"


@pytest.fixture(scope="module")
def client():
    return TestClient(create_app(Settings()))


def test_home_page_is_served(client):
    res = client.get("/")
    assert res.status_code == 200
    assert "text/html" in res.headers["content-type"]
    for needle in ('id="file"', 'id="run"', 'id="rate"', 'id="single"', "flag means unusual"):
        assert needle in res.text


def test_static_files_are_served(client):
    assert client.get("/app.js").status_code == 200
    assert client.get("/styles.css").status_code == 200


def test_website_has_security_headers(client):
    for path in ("/", "/app.js", "/styles.css"):
        res = client.get(path)
        assert res.headers["content-security-policy"] == CSP
        assert res.headers["x-content-type-options"] == "nosniff"


def test_api_routes_still_win_and_docs_have_no_csp(client):
    assert client.get("/health").json()["status"] == "ok"
    assert client.get("/model/info").status_code == 200
    docs = client.get("/docs")
    assert docs.status_code == 200
    assert "content-security-policy" not in docs.headers
    assert "content-security-policy" not in client.get("/openapi.json").headers


def test_unknown_run_is_json_404_not_the_website(client):
    res = client.get("/runs/nope")
    assert res.status_code == 404
    assert "detail" in res.json()


def test_api_works_without_a_website_folder(tmp_path):
    api = TestClient(create_app(Settings(web_dir=tmp_path)))
    assert api.get("/health").status_code == 200
    assert api.get("/").status_code == 404


def test_page_has_no_inline_styles_or_scripts():
    """The CSP forbids them, so the page must not rely on them."""
    html = (WEB / "index.html").read_text()
    assert not re.search(r"<style", html, re.IGNORECASE)
    assert not re.search(r"\sstyle=", html, re.IGNORECASE)
    assert not re.search(r"<script(?![^>]*\ssrc=)", html, re.IGNORECASE)
    assert not re.search(r"\son\w+=", html, re.IGNORECASE)


def test_user_data_is_never_inserted_as_html():
    js = (WEB / "app.js").read_text()
    assert "innerHTML" not in js
    assert "insertAdjacentHTML" not in js
    assert "document.write" not in js


# ---- the CSV a reviewer downloads must not run formulas that came from the uploaded file
def test_downloaded_report_neutralises_formulas(raw):
    from api.main import spreadsheet_safe

    evil = pd.DataFrame({"merchant": ['=HYPERLINK("http://x","a")', "+cmd|' /C calc'!A0", "@SUM(1)", "-2+3", "Normal Shop", None],
                         "amount": [1.0, -5.0, 3.0, 4.0, 5.0, 6.0], "reason": ["=1+1", "ok", "ok", "ok", "ok", "ok"]})
    safe = spreadsheet_safe(evil)
    assert list(safe["merchant"][:5]) == ["'=HYPERLINK(\"http://x\",\"a\")", "'+cmd|' /C calc'!A0", "'@SUM(1)", "'-2+3", "Normal Shop"]
    assert pd.isna(safe["merchant"][5])
    assert list(safe["amount"]) == list(evil["amount"])         # real numbers, even negative ones, stay numbers
    assert safe["reason"][0] == "'=1+1"
    assert evil["merchant"][0].startswith("=")                    # the input is not modified


def test_report_endpoint_applies_it(raw):
    from fastapi.testclient import TestClient

    data = raw.copy()
    data.loc[data.index[:5], "Merchant"] = '=HYPERLINK("http://x","a")'
    app = create_app(Settings())
    client = TestClient(app)
    run = client.post("/score", files={"file": ("e.csv", data.to_csv(index=False).encode(), "text/csv")}).json()["run_id"]
    text = client.get(f"/runs/{run}/report.csv").text
    assert "'=HYPERLINK" in text
    assert ",=HYPERLINK" not in text