# Expense Anomaly Auditor

Flags unusual transactions with K-Means. One scoring engine, used by an API, a Streamlit prototype and a website.

```
Website ─┐
         ├─► FastAPI ─► anomaly_auditor (engine) ─► saved model files
Streamlit ┘
```

## Project layout

| Folder | What lives there | Build step |
|--------|------------------|-----------|
| `src/anomaly_auditor/` | The engine: schema, cleaning, features, scoring, explanations | 2 |
| `api/` | FastAPI backend | 3 |
| `app/` | Streamlit prototype and the API client | 4 |
| `web/` | Website (plain HTML, CSS, JavaScript; served by the API) | 5 |
| `scripts/` | Command-line tools (validation) | 6 |
| `tests/` | pytest tests | every step |
| `notebooks/` | The analysis notebook | done |
| `data/`, `models/`, `outputs/` | Local data, saved models, reports (not committed) | |
| `docs/` | Design decisions, deployment guide | 0, 8 |

## Setup

```bash
# 1. create and activate a virtual environment
python -m venv .venv
source .venv/bin/activate          # Windows PowerShell: .venv\Scripts\Activate.ps1

# 2. install the project and the dev tools
pip install -r requirements-dev.txt

# 3. check everything works
pytest
```

All tests should pass. If `import anomaly_auditor` fails, step 2 did not finish.

## Use the engine

```python
import pandas as pd
from anomaly_auditor.engine import AnomalyEngine

raw = pd.read_csv("data/my_transactions.csv")
engine = AnomalyEngine()                       # flag_rate=0.05 flags the top 5%
ranked = engine.fit_score(raw)                 # detect columns, clean, learn normal, score
print(ranked[["rank", "amount", "category", "anomaly_score", "flagged", "reason"]].head(10))

engine.flag(ranked, flag_rate=0.02)            # change sensitivity without re-scoring (max 0.10)
engine.summary()                               # clusters, silhouette, features, cleaning report
engine.save("models/engine.joblib")            # AnomalyEngine.load(...) restores it
```

If a column is not detected, name it: `engine.fit_score(raw, overrides={"amount": "Total Spend"})`.

## Run the API

```bash
uvicorn api.main:app --reload        # then open http://127.0.0.1:8000/docs
```

| Endpoint | What it does |
|----------|--------------|
| `GET /health` | Is the service up |
| `GET /model/info` | Method, defaults, limits, recognised column names |
| `POST /columns/detect` | Upload a CSV, see which column the engine would use for each role |
| `POST /score` | Upload a CSV (+ `flag_rate`, optional `columns` JSON, `limit`); get the ranked table, summary and chart data |
| `GET /runs/{run_id}` | Same result with a different `flag_rate` (the sensitivity slider), no re-upload |
| `GET /runs/{run_id}/report.csv` | Download the audit report |
| `POST /score/transaction` | Score one new transaction against a scored file |

```bash
curl -F "file=@data/my_transactions.csv" -F "flag_rate=0.03" http://127.0.0.1:8000/score
```

Limits and CORS can be changed with environment variables: `ANOMALY_MAX_UPLOAD_MB`, `ANOMALY_MAX_ROWS`,
`ANOMALY_MAX_RUNS`, `ANOMALY_RUN_TTL_SECONDS`, `ANOMALY_MAX_TABLE_ROWS`, `ANOMALY_CORS_ORIGINS` (comma separated).
Scored files are kept in memory for one hour, so a restart clears them.

## Run the website

The website is served by the API itself, so there is nothing else to start:

```bash
uvicorn api.main:app --reload        # then open http://127.0.0.1:8000/
```

It has the same flow as the Streamlit prototype (upload, check columns, find unusual transactions, change
sensitivity, charts, downloads, one-transaction checker). It needs no build step and loads nothing from the
internet. All text from a CSV is shown as plain text, and a Content-Security-Policy header blocks inline
scripts. `/docs` keeps working. To use another folder for the site, set `ANOMALY_WEB_DIR`. To use the page
with an API on another address, open `index.html` as `/?api=http://host:8000`.

## Run the Streamlit prototype

Start the API, then in a second terminal:

```bash
streamlit run app/streamlit_app.py          # http://localhost:8501
```

If the API is not at `http://127.0.0.1:8000`, set `ANOMALY_API_URL` (or edit the address in the sidebar).
The app uploads a CSV, shows the detected columns for you to correct, runs the audit through the API, and
offers a sensitivity slider (no re-run), charts, behaviour groups, CSV downloads and a one-transaction checker.
It holds no scoring logic: everything goes through `app/client.py`.

## Docker, CI and deployment

```bash
docker compose up --build        # website + API on :8000, Streamlit on :8501
```

`Dockerfile` (API + website), `Dockerfile.streamlit`, `docker-compose.yml`, `.github/workflows/ci.yml` (lint, tests
and a Docker smoke check on every push) and `render.yaml` (hosting blueprint). Steps and cautions for a public demo
are in `docs/deploy.md`. The API runs with one worker on purpose, because scored files are kept in its memory.

## Validate the engine

There are no fraud labels to learn from, so the engine is checked in label-free ways: hide made-up anomalies in
the file (a very large amount, a purchase at an odd hour, a merchant never seen before) and count how many land
in the top 5%; compare with simpler methods (plain K-Means distance, Isolation Forest, amount z-scores); and fit
twice on different parts of the file to see whether the same transactions are flagged. If the file has a 0/1 fraud
column, it also reports how many known frauds the flags catch (the label is never shown to the engine).

```bash
python scripts/validate.py data/transactions.csv                      # samples 50,000 rows by default
python scripts/validate.py data/transactions.csv --sample 0 --repeats 5   # all rows (slow)
```

Results are printed and saved in `outputs/validation/`. Read the verdict honestly: a tie with a baseline is
reported as a tie. The engine picks the number of groups k automatically, taking the smallest k within
`k_tolerance` (0.03) of the best silhouette so the choice does not flip between samples. For a fully repeatable
audit, fix it: `AnomalyEngine(k=5)`.

## How the score works

1. Features are built per transaction (amount compared with its category, merchant rarity, time of day, gap since the card's previous transaction, category flags) and standardised.
2. K-Means groups transactions; k is chosen automatically by silhouette score.
3. **Behaviour signal:** distance to the nearest *normal* cluster centre, normalised inside that cluster. Clusters holding under 2% of transactions are not treated as normal behaviour and add extra weight.
4. **Amount signal:** how far the amount is from what is typical for its category.
5. Both signals are added, rows are ranked, and the top `flag_rate` are flagged with a plain-language reason.

A flag means *unusual*, not *fraudulent*. A person decides.

## Roadmap

See the build roadmap: engine, API, Streamlit, website, validation, deployment.

## Status

Steps 1 (setup), 2 (engine), 3 (API), 4 (Streamlit prototype), 5 (website), 6 (validation) and 8 (Docker, CI, deployment files) done; 120 tests pass. Next: Step 9, demo and handover (Step 7, reviewer feedback, is optional).