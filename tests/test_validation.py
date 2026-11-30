"""Step 6: the validation checks themselves must behave, or their numbers mean nothing."""
from __future__ import annotations

import numpy as np
import pandas as pd
import pytest
from tests.conftest import make_transactions

from anomaly_auditor.engine import AnomalyEngine, EngineError
from anomaly_auditor.validation import (
    BASELINES,
    ENGINE_NAME,
    INJECTION_KINDS,
    evaluate_injection,
    inject_anomalies,
    label_check,
    method_scores,
    stability,
    validate,
)


@pytest.fixture(scope="module")
def cleaned():
    raw, _ = make_transactions(2000, seed=7, n_anomalies=0)
    return AnomalyEngine().prepare(raw)[0]


def test_injection_adds_rows_and_leaves_the_input_alone(cleaned):
    before = cleaned.copy()
    frame, kinds = inject_anomalies(cleaned, rate=0.02, seed=1)
    pd.testing.assert_frame_equal(cleaned, before)
    assert len(frame) == len(cleaned) + len(kinds)
    assert not set(kinds.index) & set(cleaned.index)           # planted rows have their own ids
    assert frame.index.is_unique
    assert set(kinds.unique()) == set(INJECTION_KINDS)


def test_each_kind_really_is_abnormal(cleaned):
    frame, kinds = inject_anomalies(cleaned, seed=2)
    planted = frame.loc[kinds.index]
    spike = planted[kinds == "amount_spike"]
    assert (spike["amount"] > 3 * cleaned["amount"].median()).mean() > 0.9
    odd = planted[kinds == "odd_hour"]
    assert odd["date"].dt.hour.between(2, 4).all()
    new = planted[kinds == "new_merchant"]
    assert not new["merchant"].isin(cleaned["merchant"]).any()


def test_injection_is_repeatable_and_seeded(cleaned):
    a = inject_anomalies(cleaned, seed=3)[1]
    b = inject_anomalies(cleaned, seed=3)[1]
    c = inject_anomalies(cleaned, seed=4)[1]
    assert a.equals(b)
    assert not a.equals(c)


def test_bad_rate_is_refused(cleaned):
    with pytest.raises(ValueError):
        inject_anomalies(cleaned, rate=0.5)


def test_works_without_a_merchant_column(cleaned):
    _, kinds = inject_anomalies(cleaned.drop(columns=["merchant"]), seed=1)
    assert "new_merchant" not in set(kinds)
    assert len(kinds) >= 30


def test_every_method_scores_every_row(cleaned):
    frame, _ = inject_anomalies(cleaned, seed=1)
    scores = method_scores(frame)
    assert set(scores) == {ENGINE_NAME, *BASELINES}
    for s in scores.values():
        assert len(s) == len(frame)
        assert np.isfinite(s.to_numpy()).all()
        assert s.index.equals(frame.index)


def test_engine_finds_most_planted_anomalies_and_beats_naive_baselines(cleaned):
    result = evaluate_injection(cleaned, repeats=2)
    summary, by_kind = result["summary"], result["by_kind"]
    assert summary.loc[ENGINE_NAME, "recall_top_5pct_mean"] >= 0.7
    assert summary.loc[ENGINE_NAME, "recall_top_5pct_mean"] > summary.loc["Global amount z-score",
                                                                          "recall_top_5pct_mean"]
    assert by_kind.loc[ENGINE_NAME, "amount_spike"] >= 0.9
    assert list(summary.index) == [ENGINE_NAME, *BASELINES]


def test_stability_report_shape_and_range(cleaned):
    st = stability(cleaned, repeats=2)
    assert len(st) == 2
    assert st[["jaccard_top", "jaccard_top1pct", "rank_correlation"]].apply(lambda c: c.between(0, 1)).all().all()
    assert (st["rank_correlation"] > 0.8).all()


def test_label_check_is_skipped_without_labels(cleaned):
    assert label_check(cleaned) is None
    bad = cleaned.assign(label="yes")
    assert label_check(bad) is None


def test_label_check_measures_known_frauds(cleaned):
    frame, kinds = inject_anomalies(cleaned, seed=5)
    spikes = kinds.index[kinds == "amount_spike"]
    labelled = frame.assign(label=0)
    labelled.loc[spikes, "label"] = 1
    table = label_check(labelled)
    assert table.loc[ENGINE_NAME, "share_of_all_frauds"] >= 0.7
    assert table.loc[ENGINE_NAME, "lift"] > 5
    assert (table["share_of_all_frauds"] <= 1).all()


def test_label_is_never_given_to_the_model(cleaned, monkeypatch):
    seen = []
    original = AnomalyEngine.fit
    monkeypatch.setattr(AnomalyEngine, "fit", lambda self, df: (seen.append(list(df.columns)), original(self, df))[1])
    label_check(cleaned.assign(label=np.r_[np.ones(20), np.zeros(len(cleaned) - 20)]))
    assert seen and all("label" not in cols for cols in seen)


def test_full_report_and_verdict_are_readable(cleaned):
    report = validate(cleaned, repeats=2)
    lines = report.verdict()
    assert any("Planted anomalies" in line for line in lines)
    assert any("Stability" in line for line in lines)
    assert report.labels is None


def test_too_few_rows_is_a_clear_error(cleaned):
    with pytest.raises(EngineError, match="at least"):
        validate(cleaned.head(50))


def test_verdict_does_not_overclaim_a_tie(cleaned):
    report = validate(cleaned, repeats=2)
    s = report.injection["summary"]
    col = "recall_top_5pct_mean"

    def with_best_baseline(value):
        s.loc[ENGINE_NAME, col] = 0.80
        s.loc[list(BASELINES), col] = 0.10
        s.loc["Isolation Forest", col] = value
        return report.verdict()

    assert any("level with the best baseline" in line for line in with_best_baseline(0.82))
    assert any("beats every baseline" in line for line in with_best_baseline(0.60))
    assert any("does NOT beat" in line for line in with_best_baseline(0.95))