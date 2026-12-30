"""Forward tracker for the Steady mix: four ETFs at equal risk, each held only while it is trending up (see configs/steady_mix_track_v39.yaml,
which holds the frozen rule and its verdict).

Refreshes the five ETFs' daily bars (read-only market data), scores the mix against SPY, and writes artifacts/reports/steady_mix_track/tracker.md.
Research only: no order is placed anywhere.

    .venv/Scripts/python.exe scripts/trackers/v39_steady_mix_track.py              # the nightly run
    .venv/Scripts/python.exe scripts/trackers/v39_steady_mix_track.py --no-fetch   # with the bars already here
    .venv/Scripts/python.exe scripts/trackers/v39_steady_mix_track.py --history 2017-07-03   # the rule on past days: not a verdict, writes nothing
"""

from __future__ import annotations

import argparse
import hashlib
import inspect
import json
import sys
from datetime import UTC, date, datetime
from pathlib import Path

import numpy as np
import yaml

from atlas.feeds.alpaca import HISTORY_BARS_PATH, HISTORY_PATHS, history_end, http_fetch, iter_history, load_credentials
from atlas.swing.backtest import summary
from atlas.swing.data import Panel, daily_rows, load_panel, save_daily
from atlas.swing.track import last_complete_day

CONFIG = Path("configs/steady_mix_track_v39.yaml")
LONG = 60  # annual figures and Sharpe are shown only after this many days, as in the other trackers
WARMUP = 300  # sessions needed before the first scored day, so the slowest average is settled
NAME = "Steady mix"


def ew_mean(x: np.ndarray, span: float) -> np.ndarray:
    """Exponentially weighted mean along the first axis, each row weighing only itself and what came before."""
    keep, total, weight, out = 1 - 2 / (span + 1), np.zeros(x.shape[1:]), 0.0, np.empty_like(x)
    for t, row in enumerate(x):
        total, weight = total * keep + row, weight * keep + 1
        out[t] = total / weight
    return out


def ew_cov(x: np.ndarray, span: float) -> np.ndarray:
    """Exponentially weighted covariance of the columns after each row, corrected for the small sample."""
    keep = 1 - 2 / (span + 1)
    mean, xy = ew_mean(x, span), ew_mean(x[:, :, None] * x[:, None, :], span)
    n = np.arange(1, len(x) + 1)
    w, w2 = (1 - keep**n) / (1 - keep), (1 - keep ** (2 * n)) / (1 - keep**2)
    with np.errstate(divide="ignore", invalid="ignore"):
        return (xy - mean[:, :, None] * mean[:, None, :]) * (w**2 / (w**2 - w2))[:, None, None]


def targets(rule: dict, excess: np.ndarray) -> np.ndarray:
    """The mix wanted after each day's close (rows add up to at most 1; the rest is T-bills), from returns above T-bills up to that day."""
    index = np.cumprod(1 + excess, axis=0)
    moves = np.diff(index, axis=0, prepend=index[:1])
    short = np.sqrt(np.diagonal(ew_cov(moves[1:], 35), axis1=1, axis2=2))  # the first row has no move
    short = np.vstack([np.full((1, index.shape[1]), np.nan), short])
    long = np.array([np.nanmean(short[max(20, t - 2519): t + 1], axis=0) if t >= 20 else short[0] for t in range(len(short))])
    vol = 0.7 * short + 0.3 * long
    trend = np.mean([np.clip((ew_mean(index, n) - ew_mean(index, 4 * n)) / vol * scale, -20, 20) for n, scale in rule["trend_speeds"].items()], axis=0)
    share = 1 / len(rule["etfs"]) * rule["target_vol"] / np.maximum(vol * 16 / index, 0.01)
    cov, out = ew_cov(excess, 125) * 256, np.zeros_like(excess)
    for t in range(WARMUP - 1, len(excess)):
        whole = share[t] * np.clip(rule["target_vol"] / np.sqrt(share[t] @ cov[t] @ share[t]), 1, rule["max_scale"]) * (trend[t] >= 0)
        out[t] = whole * min(1.0, 1 / max(whole.sum(), 1e-9))
    return out


def returns(rule: dict, p: Panel) -> tuple[dict[str, np.ndarray], np.ndarray]:
    """Daily returns from first_day of the mix, SPY and T-bills, and the mix's weights after the last close. The mix starts in T-bills."""
    at = {s: j for j, s in enumerate(p.symbols)}
    px, bil = p.close[:, [at[s] for s in rule["etfs"]]], p.close[:, at[rule["cash_symbol"]]]
    g, cash = np.vstack([np.zeros((1, px.shape[1])), px[1:] / px[:-1] - 1]), np.r_[0.0, bil[1:] / bil[:-1] - 1]
    a = next((t for t, d in enumerate(p.dates) if d >= date.fromisoformat(rule["first_day"])), len(p.dates))
    w, out = np.zeros(px.shape[1]), []
    if a == len(p.dates):
        return {}, w
    if a < WARMUP:
        sys.exit(f"refused: only {a} sessions of history before {rule['first_day']}, the rule needs {WARMUP}")
    want = targets(rule, g - cash[:, None])
    for t in range(a, len(p.dates)):
        day = float(w @ g[t] + (1 - w.sum()) * cash[t])
        w = w * (1 + g[t]) / (1 + day)
        if p.dates[t].isocalendar()[:2] != p.dates[t - 1].isocalendar()[:2]:  # a new week: trade last week's decision at this close
            day = (1 + day) * (1 - float(np.abs(want[t - 1] - w).sum()) * rule["cost_bps"] / 1e4) - 1
            w = want[t - 1]
        out.append(day)
    spy = p.close[:, at["SPY"]]
    return dict(mix=np.array(out), SPY=spy[a:] / spy[a - 1: -1] - 1, rf=cash[a:]), w


def verdict(rule: dict, r: dict[str, np.ndarray]) -> str:
    n = rule["review_sessions"]
    days = len(r["mix"]) if r else 0
    if days < n:
        return f"Not reviewed yet: {days} of {n} sessions. Nothing before then is a verdict."
    m, s = (summary(r[k][:n], r["rf"][:n]) for k in ("mix", "SPY"))
    return f"Review after {n} sessions: {'PASS' if m['sharpe'] > s['sharpe'] and abs(m['max_drawdown']) < abs(s['max_drawdown']) / 2 else 'FAIL'}."


def fingerprint(rule: dict) -> str:
    code = [inspect.getsource(x) for x in (ew_mean, ew_cov, targets, returns, verdict)]
    return hashlib.sha256(json.dumps(dict(rule=rule, warmup=WARMUP, code=code), sort_keys=True).encode("utf-8")).hexdigest()


def check_state(rule: dict, state_path: Path) -> dict:
    """Refuses a changed rule."""
    fp = fingerprint(rule)
    state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.exists() else dict(fingerprint=fp, frozen=str(date.today()))
    if state["fingerprint"] != fp:
        sys.exit("refused: the frozen rule in configs/steady_mix_track_v39.yaml or its code has changed")
    return state


def refresh(cfg: dict) -> None:
    """The five ETFs' daily bars, adjusted for splits and dividends, through the last complete day."""
    rule, now = cfg["rule"], datetime.now(UTC)
    last, end = last_complete_day(now), history_end(str(now.date()), now)
    fetch, rows = http_fetch(load_credentials(Path(".env")), timeout_s=60, allowed=HISTORY_PATHS), {}
    for s in [*rule["etfs"], rule["cash_symbol"]]:
        got = daily_rows(iter_history(fetch, HISTORY_BARS_PATH, s, f"{rule['history_start']}T00:00:00Z", end, "sip", min_interval_s=1.0,
                                      extra={"timeframe": "1Day", "adjustment": "all"}))
        rows[s] = [r for r in got if r["date"] <= last]
        if not rows[s]:
            sys.exit(f"refused: no bars for {s}")
    save_daily(rows, Path(cfg["data_dir"]), dict(source="alpaca-sip-1Day", adjustment="all (splits and dividends)", through=str(last),
                                              license_notes="Alpaca historical market data, downloaded for personal research; check Alpaca's data terms before sharing"))


def table(r: dict[str, np.ndarray]) -> list[str]:
    days, total = len(r["mix"]), {k: float(np.prod(1 + r[k]) - 1) for k in ("mix", "SPY")}
    lines = ["| Book | Return | vs SPY | Return/yr | Sharpe | Max DD |", "|---|---|---|---|---|---|"]
    for k, name in dict(mix=NAME, SPY="SPY").items():
        s = summary(r[k], r["rf"])
        lines.append(f"| {name} | {total[k]:+.2%} | {'' if k == 'SPY' else f'{total[k] - total['SPY']:+.2%}'} | {f'{s['ann_return']:+.1%}' if days >= LONG else '-'} | {f'{s['sharpe']:.2f}' if days >= LONG else '-'} | {s['max_drawdown']:.1%} |")
    return lines


def report(rule: dict, state: dict, p: Panel, r: dict[str, np.ndarray], w: np.ndarray) -> str:
    lines = [f"# {NAME}: forward tracker", "", f"Frozen {state['frozen']}, first day {rule['first_day']}. Research only: no order is placed anywhere, and holdings are not advice.", "",
             f"**{verdict(rule, r)}**", ""]
    if r:
        lines += [f"Days {p.dates[len(p.dates) - len(r['mix'])]} to {p.dates[-1]}. Annual figures and Sharpe are shown after {LONG} days.", "", *table(r), ""]
    held = [(s, x) for s, x in [*zip(rule["etfs"], w), (rule["cash_symbol"], 1 - w.sum())] if x > 5e-4]
    lines += ["Combined weights: " + ", ".join(f"{s} {x:.1%}" for s, x in sorted(held, key=lambda y: -y[1])), "",
              f"{rule['cash_symbol']} is T-bills: where the share of every ETF in a downtrend waits.", ""]
    return "\n".join(lines)


def run(cfg: dict, fetch: bool = True) -> str:
    rule, out = cfg["rule"], Path(cfg["out_dir"])
    state_path = out / "state.json"
    state = check_state(rule, state_path)  # refuse a changed rule before downloading anything
    if fetch:
        refresh(cfg)
    p = load_panel(Path(cfg["data_dir"]), [*rule["etfs"], rule["cash_symbol"]])
    r, w = returns(rule, p)
    text = report(rule, state, p, r, w)
    out.mkdir(parents=True, exist_ok=True)
    state_path.write_text(json.dumps(state, indent=2), encoding="utf-8")
    (out / "tracker.md").write_text(text, encoding="utf-8")
    return text


def history(cfg: dict, first: str) -> str:
    """The rule on days that had already happened: a check of the code against real ETF bars, never a verdict."""
    rule = {**cfg["rule"], "first_day": first}
    p = load_panel(Path(cfg["data_dir"]), [*rule["etfs"], rule["cash_symbol"]])
    r, _ = returns(rule, p)
    return "\n".join([f"{NAME} on past days, {first} to {p.dates[-1]}. Not a verdict: the rule was chosen knowing these years.", "", *table(r)])


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--no-fetch", action="store_true", help="use the bars already in data_dir")
    ap.add_argument("--history", metavar="YYYY-MM-DD", help="print the rule's result on past days from this date, and stop")
    args, cfg = ap.parse_args(), yaml.safe_load(CONFIG.read_text(encoding="utf-8"))
    print(history(cfg, args.history) if args.history else run(cfg, fetch=not args.no_fetch))
