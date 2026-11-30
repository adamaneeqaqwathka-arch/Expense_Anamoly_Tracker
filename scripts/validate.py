"""Step 6: check how well the engine works on a real file.

    python scripts/validate.py data/transactions.csv
    python scripts/validate.py data/transactions.csv --sample 50000 --repeats 5

Prints the results and saves them in outputs/validation/ (CSV files plus a short summary.txt).
Large files are sampled (default 50,000 rows) so the checks finish in minutes, not hours.
"""
from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from anomaly_auditor.engine import AnomalyEngine, EngineError
from anomaly_auditor.schema import SchemaError
from anomaly_auditor.validation import validate


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("csv", help="the transactions file")
    ap.add_argument("--sample", type=int, default=50_000, help="rows to use (0 = all rows); default 50000")
    ap.add_argument("--repeats", type=int, default=5, help="times to plant anomalies; default 5")
    ap.add_argument("--top-rate", type=float, default=0.05, help="share of rows counted as flagged; default 0.05")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--out", default="outputs/validation", help="folder for the results")
    args = ap.parse_args(argv)

    try:
        raw = pd.read_csv(args.csv, low_memory=False)
        cleaned, cmap, _ = AnomalyEngine().prepare(raw)
    except (OSError, SchemaError, EngineError, pd.errors.ParserError) as err:
        print(f"Could not read the file: {err}", file=sys.stderr)
        return 1
    print(f"{len(raw):,} rows read, {len(cleaned):,} usable. Columns used: {cmap.used()}")
    if args.sample and len(cleaned) > args.sample:
        cleaned = cleaned.sample(args.sample, random_state=args.seed).sort_index()
        print(f"Using a random sample of {len(cleaned):,} rows.")

    start = time.time()
    try:
        result = validate(cleaned, repeats=args.repeats, top_rate=args.top_rate, seed=args.seed)
    except EngineError as err:
        print(f"Cannot validate: {err}", file=sys.stderr)
        return 1
    pd.set_option("display.width", 200)
    pd.set_option("display.max_columns", 20)

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    result.injection["summary"].to_csv(out / "planted_summary.csv")
    result.injection["by_kind"].to_csv(out / "planted_by_kind.csv")
    result.stability.to_csv(out / "stability.csv", index=False)
    if result.labels is not None:
        result.labels.to_csv(out / "label_check.csv")

    print("\nPLANTED ANOMALIES (mean and spread over repeats)")
    print(result.injection["summary"].to_string())
    print("\nRECALL BY KIND OF ANOMALY")
    print(result.injection["by_kind"].to_string())
    print("\nSTABILITY")
    print(result.stability.to_string(index=False))
    if result.labels is not None:
        print("\nKNOWN FRAUD LABELS (never shown to the engine)")
        print(result.labels.to_string())
    else:
        print("\nNo usable 0/1 label column, so the fraud-label check was skipped.")

    verdict = "\n".join(result.verdict())
    (out / "summary.txt").write_text(f"Rows used: {result.rows_used:,}\n{verdict}\n")
    print(f"\nVERDICT\n{verdict}\n\nSaved to {out}/ in {time.time() - start:.0f}s.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())