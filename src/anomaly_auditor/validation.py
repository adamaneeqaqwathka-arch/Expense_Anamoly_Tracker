"""Step 6: how do we know the flags mean anything?

There are no "this is anomalous" labels to learn from, so we test the engine in three label-free ways:

1. Planted anomalies. Copies of real rows are made abnormal in a known way and hidden in the file. We then see
   how many of them the engine ranks in its top 5%. Three kinds are planted: a very large amount, a purchase at
   an odd hour, and a merchant never seen before.
2. Baselines. The same test is run for simpler methods (a plain amount z-score, plain K-Means distance, and
   Isolation Forest) so the engine's score has something to be compared with.
3. Stability. The engine is fitted twice on different random 80% parts of the file; if the flags are real, mostly
   the same transactions are flagged both times.

If the file has a fraud-label column, label_check() adds a fourth view: how many known frauds land in the flags.

All functions take the *cleaned* table (AnomalyEngine.prepare) and never change it.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd
from sklearn.ensemble import IsolationForest
from sklearn.metrics import roc_auc_score

from .engine import AnomalyEngine, EngineError

INJECTION_KINDS = ("amount_spike", "odd_hour", "new_merchant")
ENGINE_NAME = "K-Means auditor (ours)"
BASELINES = ("Plain K-Means distance", "Isolation Forest", "Category amount z-score", "Global amount z-score")


# ---------------------------------------------------------------------------- planting anomalies
def inject_anomalies(cleaned: pd.DataFrame, rate: float = 0.01, seed: int = 0,
                     min_count: int = 30) -> tuple[pd.DataFrame, pd.Series]:
    """Hide made-up anomalies in a copy of the file.

    Returns (the file with extra rows, a Series mapping each planted row to its kind). Planted rows are copies of
    real rows that were changed, so everything else about them looks normal. The input is not modified.
    """
    if not 0 < rate <= 0.05:
        raise ValueError("rate must be between 0 and 0.05")
    rng = np.random.default_rng(seed)
    kinds = [k for k in INJECTION_KINDS if k != "new_merchant" or "merchant" in cleaned.columns]
    n_plant = max(min_count, round(rate * len(cleaned)))
    n_plant = min(n_plant, len(cleaned))
    picks = cleaned.iloc[rng.choice(len(cleaned), size=n_plant, replace=False)].copy()
    assigned = np.array([kinds[i % len(kinds)] for i in range(n_plant)])
    rng.shuffle(assigned)

    spike = assigned == "amount_spike"
    picks.loc[spike, "amount"] = (picks.loc[spike, "amount"] * rng.uniform(5, 15, spike.sum())).round(2)

    odd = assigned == "odd_hour"
    if odd.any():
        base = picks.loc[odd, "date"].dt.normalize()
        picks.loc[odd, "date"] = (base + pd.to_timedelta(rng.integers(2, 5, odd.sum()), unit="h")
                                  + pd.to_timedelta(rng.integers(0, 60, odd.sum()), unit="m"))

    new = assigned == "new_merchant"
    if new.any():
        picks.loc[new, "merchant"] = [f"unseen_merchant_{i}" for i in range(new.sum())]
        picks.loc[new, "amount"] = (picks.loc[new, "amount"] * 3).round(2)

    first = int(cleaned.index.max()) + 1 if cleaned.index.dtype.kind in "iu" else len(cleaned)
    picks.index = pd.Index(range(first, first + n_plant), name=cleaned.index.name)
    if "txn_id" in picks.columns:
        picks["txn_id"] = [f"PLANTED{i}" for i in picks.index]
    if "label" in picks.columns:
        picks["label"] = np.nan                    # a planted row is not a real labelled transaction
    kind = pd.Series(assigned, index=picks.index, name="kind")
    return pd.concat([cleaned, picks]), kind


# ---------------------------------------------------------------------------- the methods being compared
def method_scores(frame: pd.DataFrame, seed: int = 0, engine_kwargs: dict | None = None) -> dict[str, pd.Series]:
    """Score every row with the engine and each baseline. Higher = more unusual. All are fitted on `frame`."""
    kwargs = {"random_state": seed, **(engine_kwargs or {})}
    engine = AnomalyEngine(**kwargs).fit(frame)
    ours = engine.score(frame)["anomaly_score"].reindex(frame.index)

    plain = AnomalyEngine(**{**kwargs, "amount_weight": 0.0, "small_weight": 0.0}).fit(frame)
    plain_scores = plain.score(frame)["anomaly_score"].reindex(frame.index)

    X = engine.builder_.transform(frame)
    forest = IsolationForest(n_estimators=200, random_state=seed, n_jobs=-1).fit(X)
    iso = pd.Series(-forest.score_samples(X), index=frame.index)

    cat_z = engine.builder_.full(frame)["amt_cat_z"].abs()
    log_amt = np.log1p(frame["amount"])
    global_z = ((log_amt - log_amt.mean()) / (log_amt.std() or 1.0)).abs()
    return {ENGINE_NAME: ours, "Plain K-Means distance": plain_scores, "Isolation Forest": iso,
            "Category amount z-score": pd.Series(cat_z.to_numpy(), index=frame.index),
            "Global amount z-score": pd.Series(global_z.to_numpy(), index=frame.index)}


def _recall_at(scores: pd.Series, targets: pd.Index, top_rate: float) -> float:
    n_top = max(1, round(top_rate * len(scores)))
    top = scores.sort_values(ascending=False, kind="stable").index[:n_top]
    return float(len(set(top) & set(targets)) / len(targets)) if len(targets) else float("nan")


def evaluate_injection(cleaned: pd.DataFrame, repeats: int = 5, top_rate: float = 0.05, rate: float = 0.01,
                       seed: int = 0, engine_kwargs: dict | None = None) -> dict[str, pd.DataFrame]:
    """Plant anomalies `repeats` times (different rows, different seeds) and score every method.

    Returns {"summary": one row per method (mean and spread over the repeats),
             "by_kind": recall at top_rate for each kind of planted anomaly}.
    """
    if repeats < 1:
        raise ValueError("repeats must be at least 1")
    rows, kind_rows = [], []
    for r in range(repeats):
        frame, kinds = inject_anomalies(cleaned, rate=rate, seed=seed + r)
        scores = method_scores(frame, seed=seed + r, engine_kwargs=engine_kwargs)
        is_planted = frame.index.isin(kinds.index)
        for name, s in scores.items():
            pct = s.rank(pct=True) * 100
            rows.append({"method": name, "repeat": r,
                         f"recall_top_{int(top_rate * 100)}pct": _recall_at(s, kinds.index, top_rate),
                         "mean_percentile": float(pct.loc[kinds.index].mean()),
                         "auc": float(roc_auc_score(is_planted, s.to_numpy()))})
            for kind in kinds.unique():
                kind_rows.append({"method": name, "repeat": r, "kind": kind,
                                  "recall": _recall_at(s, kinds.index[kinds == kind], top_rate)})
    detail = pd.DataFrame(rows)
    recall_col = f"recall_top_{int(top_rate * 100)}pct"
    order = [ENGINE_NAME, *BASELINES]
    summary = detail.groupby("method")[[recall_col, "mean_percentile", "auc"]].agg(["mean", "std"]).reindex(order)
    summary.columns = [f"{a}_{b}" for a, b in summary.columns]
    by_kind = (pd.DataFrame(kind_rows).groupby(["method", "kind"])["recall"].mean().unstack("kind")
               .reindex(order))
    return {"summary": summary.round(3), "by_kind": by_kind.round(3)}


# ---------------------------------------------------------------------------- stability
def stability(cleaned: pd.DataFrame, repeats: int = 3, top_rate: float = 0.05, seed: int = 0,
              engine_kwargs: dict | None = None) -> pd.DataFrame:
    """Fit on two different random 80% parts of the file, score the whole file, compare the flagged sets.

    jaccard_top: share of the top `top_rate` flags that both fits agree on (1 = identical).
    jaccard_top1pct: the same for the 1% most unusual transactions, the flags that matter most.
    rank_correlation: Spearman correlation of the two score lists over the whole file.
    k_a, k_b: how many behaviour groups each fit chose. When these differ the flags move, because the number
    of groups is picked automatically and can change when two choices score almost the same.
    """
    rng = np.random.default_rng(seed)

    def top_set(scores: pd.Series, rate: float) -> set:
        n_top = max(1, round(rate * len(scores)))
        return set(scores.sort_values(ascending=False, kind="stable").index[:n_top])

    out = []
    for r in range(repeats):
        scored, ks = [], []
        for part in range(2):
            idx = rng.choice(len(cleaned), size=int(0.8 * len(cleaned)), replace=False)
            engine = AnomalyEngine(**{"random_state": seed + 10 * r + part, **(engine_kwargs or {})})
            engine.fit(cleaned.iloc[np.sort(idx)])
            scored.append(engine.score(cleaned)["anomaly_score"].reindex(cleaned.index))
            ks.append(engine.k_)
        a, b = scored
        row = {"repeat": r, "k_a": ks[0], "k_b": ks[1], "rank_correlation": float(a.corr(b, method="spearman"))}
        for label, rate in (("jaccard_top", top_rate), ("jaccard_top1pct", 0.01)):
            x, y = top_set(a, rate), top_set(b, rate)
            row[label] = len(x & y) / len(x | y)
        out.append(row)
    cols = ["repeat", "k_a", "k_b", "jaccard_top", "jaccard_top1pct", "rank_correlation"]
    return pd.DataFrame(out)[cols].round(3)


# ---------------------------------------------------------------------------- labels (optional)
def label_check(cleaned: pd.DataFrame, top_rate: float = 0.05, seed: int = 0,
                engine_kwargs: dict | None = None) -> pd.DataFrame | None:
    """If the file has a 0/1 fraud label, how well do the flags line up with it?

    Returns one row per method, or None when there is no usable label. lift = how many times more often a flagged
    transaction is a labelled fraud than a typical transaction. The label is never shown to the engine.
    """
    if "label" not in cleaned.columns:
        return None
    label = pd.to_numeric(cleaned["label"], errors="coerce")
    if label.isna().all() or set(label.dropna().unique()) - {0, 1}:
        return None
    labelled = label.fillna(0).astype(int)
    if labelled.sum() == 0:
        return None
    frame = cleaned.drop(columns=["label"])
    rows = []
    for name, s in method_scores(frame, seed=seed, engine_kwargs=engine_kwargs).items():
        n_top = max(1, round(top_rate * len(s)))
        top = s.sort_values(ascending=False, kind="stable").index[:n_top]
        caught = int(labelled.loc[top].sum())
        rows.append({"method": name, "flagged": n_top, "known_frauds_caught": caught,
                     "share_of_all_frauds": caught / int(labelled.sum()),
                     "precision": caught / n_top, "lift": (caught / n_top) / labelled.mean(),
                     "auc": float(roc_auc_score(labelled, s.to_numpy()))})
    return pd.DataFrame(rows).set_index("method").round(3)


# ---------------------------------------------------------------------------- one call for everything
@dataclass
class ValidationReport:
    rows_used: int
    injection: dict[str, pd.DataFrame]
    stability: pd.DataFrame
    labels: pd.DataFrame | None

    def verdict(self) -> list[str]:
        """Plain-language reading of the numbers."""
        s = self.injection["summary"]
        col = next(c for c in s.columns if c.startswith("recall_top_") and c.endswith("_mean"))
        ours = float(s.loc[ENGINE_NAME, col])
        best_other = s.drop(index=ENGINE_NAME)[col].astype(float)
        lines = [(f"Planted anomalies: the engine ranks {ours:.0%} of them in its top flags "
                  f"(best baseline: {best_other.idxmax()} at {best_other.max():.0%}).")]
        margin = 0.05                      # differences smaller than this are noise at this sample size
        if ours - best_other.max() > margin:
            lines.append("The engine beats every baseline.")
        elif ours - best_other.max() >= -margin:
            lines.append(f"The engine is level with the best baseline (within {margin:.0%}); "
                         "do not claim it is better on recall alone.")
        else:
            lines.append("The engine does NOT beat every baseline; see the table before claiming it does.")
        weak = self.injection["by_kind"].loc[ENGINE_NAME]
        weak = weak[weak < 0.5]
        if len(weak):
            lines.append("Weak spot: " + ", ".join(f"{k} ({v:.0%})" for k, v in weak.items()) + ".")
        j, j1 = float(self.stability["jaccard_top"].mean()), float(self.stability["jaccard_top1pct"].mean())
        lines.append(f"Stability: two fits on different 80% parts agree on {j:.0%} of the top flags "
                     f"and {j1:.0%} of the top 1%.")
        if (self.stability["k_a"] != self.stability["k_b"]).any():
            lines.append("The number of groups changed between fits, which moves the flags; "
                         "consider fixing k (AnomalyEngine(k=...)) for a repeatable audit.")
        return lines


def validate(cleaned: pd.DataFrame, repeats: int = 5, top_rate: float = 0.05, seed: int = 0,
             engine_kwargs: dict | None = None) -> ValidationReport:
    """Run every check on a cleaned file."""
    if len(cleaned) < 200:
        raise EngineError("Need at least 200 usable transactions to validate.")
    return ValidationReport(
        rows_used=len(cleaned),
        injection=evaluate_injection(cleaned, repeats=repeats, top_rate=top_rate, seed=seed,
                                     engine_kwargs=engine_kwargs),
        stability=stability(cleaned, repeats=max(1, min(repeats, 3)), top_rate=top_rate, seed=seed,
                            engine_kwargs=engine_kwargs),
        labels=label_check(cleaned, top_rate=top_rate, seed=seed, engine_kwargs=engine_kwargs),
    )
