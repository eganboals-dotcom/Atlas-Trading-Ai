"""The Steady mix tracker: weights known only from the past, weekly trades a session later, falling ETFs parked in T-bills, and a frozen rule."""

from __future__ import annotations

import sys
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts" / "trackers"))
import v39_steady_mix_track as track  # noqa: E402
from atlas.swing.data import Panel  # noqa: E402

RULE = yaml.safe_load((ROOT / "configs" / "steady_mix_track_v39.yaml").read_text(encoding="utf-8"))["rule"]
DRIFT = {"SPY": 0.0006, "IEF": 0.0003, "GLD": 0.0005, "DBC": -0.0012}  # DBC falls the whole way


def panel(days: int = 420, seed: int = 1) -> Panel:
    dates, d = [], date(2025, 1, 1)
    while len(dates) < days:
        if d.weekday() < 5:
            dates.append(d)
        d += timedelta(days=1)
    rng = np.random.default_rng(seed)
    r = rng.normal([DRIFT[s] for s in RULE["etfs"]], [0.004, 0.002, 0.004, 0.004], (days, 4))
    close = 100 * np.cumprod(1 + np.column_stack([r, np.full(days, 0.0001)]), axis=0)
    return Panel(tuple(dates), (*RULE["etfs"], "BIL"), close, close, close, close, np.ones_like(close))


def rule_from(p: Panel, t: int) -> dict:
    return {**RULE, "first_day": str(p.dates[t])}


def test_moving_averages_match_their_definition() -> None:
    x = np.random.default_rng(0).normal(size=(30, 2))
    w = (1 - 2 / 6) ** np.arange(29, -1, -1)
    mean = (w[:, None] * x).sum(axis=0) / w.sum()
    cov = ((w[:, None] * (x - mean)).T @ (x - mean)) / w.sum() * w.sum() ** 2 / (w.sum() ** 2 - (w**2).sum())
    assert track.ew_mean(x, 5)[-1] == pytest.approx(mean)
    assert track.ew_cov(x, 5)[-1] == pytest.approx(cov)


def test_the_mix_never_borrows_and_parks_falling_etfs_in_cash() -> None:
    p = panel()
    g = p.close[1:] / p.close[:-1] - 1
    want = track.targets(RULE, np.vstack([np.zeros(4), g[:, :4] - g[:, 4:]]))[-100:]
    assert (want >= 0).all() and (want.sum(axis=1) <= 1 + 1e-12).all()
    assert (want[:, 3] == 0).all()  # DBC has been falling all along
    assert (want[:, 1] > want[:, 0]).mean() > 0.9  # the calm one gets more money


def test_it_starts_in_cash_and_trades_last_weeks_decision_at_the_first_close_of_the_week() -> None:
    p = panel()
    monday = next(t for t in range(350, 420) if p.dates[t].weekday() == 0)
    r, w = track.returns(rule_from(p, monday - 2), p)
    g = p.close[1:] / p.close[:-1] - 1
    want = track.targets(RULE, np.vstack([np.zeros(4), g[:, :4] - g[:, 4:]]))
    assert r["mix"][:2] == pytest.approx([0.0001, 0.0001])  # Thursday and Friday: all in T-bills
    friday = want[monday - 1]
    assert friday.sum() > 0.3
    assert r["mix"][2] == pytest.approx(1.0001 * (1 - friday.sum() * 5e-4) - 1)  # Monday's close: bought, costs paid
    assert r["mix"][3] == pytest.approx(friday @ g[monday, :4] + (1 - friday.sum()) * 0.0001)  # Tuesday: it earns
    assert r["SPY"] == pytest.approx(g[monday - 3:, 0]) and len(w) == 4


def test_tomorrows_prices_cannot_change_today() -> None:
    p, cut = panel(), 400
    full, _ = track.returns(rule_from(p, 340), p)
    early = Panel(p.dates[:cut], p.symbols, *(a[:cut] for a in (p.open, p.high, p.low, p.close, p.volume)))
    part, _ = track.returns(rule_from(p, 340), early)
    assert part["mix"] == pytest.approx(full["mix"][: cut - 340])


def test_nothing_is_scored_before_the_first_day_or_without_enough_history() -> None:
    p = panel()
    r, w = track.returns({**RULE, "first_day": "2030-01-02"}, p)
    assert r == {} and not w.any()
    text = track.report(RULE, dict(frozen="2026-12-30"), p, r, w)
    assert "Combined weights: BIL 100.0%" in text and "0 of 1260 sessions" in text
    with pytest.raises(SystemExit, match="history"):
        track.returns(rule_from(p, 100), p)


def test_a_changed_rule_is_refused(tmp_path: Path) -> None:
    (tmp_path / "state.json").write_text('{"fingerprint": "%s", "frozen": "2026-12-30"}' % track.fingerprint(RULE), encoding="utf-8")
    assert track.check_state(RULE, tmp_path / "state.json")["frozen"] == "2026-12-30"
    with pytest.raises(SystemExit):
        track.check_state({**RULE, "target_vol": 0.2}, tmp_path / "state.json")


def test_the_verdict_needs_a_better_sharpe_and_half_the_fall() -> None:
    rule, rf = {**RULE, "review_sessions": 4}, np.zeros(4)
    spy = np.array([0.02, -0.04, 0.03, 0.01])
    assert "Not reviewed yet" in track.verdict(rule, dict(mix=spy[:3], SPY=spy[:3], rf=rf[:3]))
    assert "PASS" in track.verdict(rule, dict(mix=np.array([0.01, -0.01, 0.01, 0.01]), SPY=spy, rf=rf))
    assert "FAIL" in track.verdict(rule, dict(mix=np.array([0.02, -0.03, 0.03, 0.03]), SPY=spy, rf=rf))  # better Sharpe, but it fell too far
