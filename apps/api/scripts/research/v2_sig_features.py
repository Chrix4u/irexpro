#!/usr/bin/env python3
"""
V2 SIG features: market-intelligence feature families (FF1..FF10) plus the
exact PI-12 baseline feature block (ported from v2-prediction-dataset.cjs
for B1 comparability). All features are CAUSAL: computed from bars fully
closed at the decision time, rolling statistics look backward only.

Research-only. Never order authority.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

# ---------------------------------------------------------------- resampling

def resample_tf(m1: pd.DataFrame, minutes: int) -> pd.DataFrame:
    """Composite bars from M1: key = floor(t / w). Close time = key + w."""
    w = minutes * 60
    tb = (m1["t"].to_numpy() // w) * w
    g = m1.groupby(tb, sort=True)
    tf = pd.DataFrame({
        "tb": g.size().index,
        "ct": g.size().index + w,
        "o": g["o"].first().to_numpy(),
        "h": g["h"].max().to_numpy(),
        "l": g["l"].min().to_numpy(),
        "c": g["c"].last().to_numpy(),
        "tv": g["tv"].sum().to_numpy(),
    }).reset_index(drop=True)
    return tf


def _rsi(c: pd.Series, period: int = 14) -> pd.Series:
    d = c.diff()
    up = d.clip(lower=0.0)
    dn = (-d).clip(lower=0.0)
    au = up.ewm(alpha=1 / period, adjust=False, min_periods=period).mean()
    ad = dn.ewm(alpha=1 / period, adjust=False, min_periods=period).mean()
    rs = au / ad.replace(0.0, np.nan)
    return (100 - 100 / (1 + rs)).fillna(50.0)


def _adx(tf: pd.DataFrame, period: int = 14) -> pd.Series:
    h, l, c = tf["h"], tf["l"], tf["c"]
    up = h.diff()
    dn = -l.diff()
    plus_dm = pd.Series(np.where((up > dn) & (up > 0), up, 0.0), index=tf.index)
    minus_dm = pd.Series(np.where((dn > up) & (dn > 0), dn, 0.0), index=tf.index)
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()],
                   axis=1).max(axis=1)
    atr = tr.ewm(alpha=1 / period, adjust=False, min_periods=period).mean()
    pdi = 100 * plus_dm.ewm(alpha=1 / period, adjust=False,
                            min_periods=period).mean() / atr.replace(0, np.nan)
    mdi = 100 * minus_dm.ewm(alpha=1 / period, adjust=False,
                             min_periods=period).mean() / atr.replace(0, np.nan)
    dx = 100 * (pdi - mdi).abs() / (pdi + mdi).replace(0, np.nan)
    return dx.ewm(alpha=1 / period, adjust=False, min_periods=period).mean()


def _true_range(tf: pd.DataFrame) -> pd.Series:
    h, l, c = tf["h"], tf["l"], tf["c"]
    return pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()],
                     axis=1).max(axis=1)


def _pivot_features(tf: pd.DataFrame, k: int) -> pd.DataFrame:
    """Fractal pivot structure (causal): pivot high at i if its high is the
    max of the window i-k..i+k and strictly above neighbours. Last-pivot
    values/ages are carried forward with ffill."""
    h = tf["h"].to_numpy()
    l = tf["l"].to_numpy()
    n = len(tf)
    ph = np.full(n, np.nan)
    pl = np.full(n, np.nan)
    for i in range(k, n - k):
        win_h = h[i - k: i + k + 1]
        win_l = l[i - k: i + k + 1]
        if h[i] >= win_h.max() and (win_h > h[i]).sum() == 0:
            ph[i + k] = h[i]  # pivot confirmed k bars later (causal)
        if l[i] <= win_l.min() and (win_l < l[i]).sum() == 0:
            pl[i + k] = l[i]
    ph_s = pd.Series(ph).replace(0.0, np.nan).ffill()
    pl_s = pd.Series(pl).replace(0.0, np.nan).ffill()
    # detect pivot confirmations: value changed vs previous confirmed
    ph_new = ph_s.notna() & (ph_s != ph_s.shift())
    pl_new = pl_s.notna() & (pl_s != pl_s.shift())
    return pd.DataFrame({
        "lastPH": ph_s, "lastPL": pl_s,
        "phAge": pd.Series(np.arange(n)).where(ph_new).ffill(),
        "plAge": pd.Series(np.arange(n)).where(pl_new).ffill(),
        "distPH": (tf["c"] - ph_s),
        "distPL": (tf["c"] - pl_s),
        "swingPos": (tf["c"] - pl_s) / (ph_s - pl_s).replace(0, np.nan),
    })


def _run_length(c: pd.Series) -> pd.Series:
    d = np.sign(c.diff().fillna(0.0))
    run = d.groupby((d != d.shift()).cumsum()).cumcount() + 1
    return (run * d).astype("float32")


def compute_tf_features(tf: pd.DataFrame, minutes: int) -> pd.DataFrame:
    """Causal per-bar features on one timeframe."""
    c = tf["c"].astype("float64")
    ret1 = np.log(c).diff()
    f = pd.DataFrame(index=tf.index)
    f["mom"] = ret1.rolling(3).sum()
    f["mom6"] = ret1.rolling(6).sum()
    f["mom24"] = ret1.rolling(24).sum()
    f["vol6"] = ret1.rolling(6).std(ddof=1)
    f["vol24"] = ret1.rolling(24).std(ddof=1)
    f["rvRatio"] = f["vol6"] / f["vol24"].replace(0, np.nan)
    tr = _true_range(tf)
    f["atr14"] = tr.rolling(14).mean() if minutes < 60 else tr.rolling(
        max(4, minutes // 60)).mean()
    f["atrLong"] = tr.rolling(100).mean() if minutes < 60 else tr.rolling(
        max(12, minutes // 6)).mean()
    f["atrRatio"] = f["atr14"] / f["atrLong"].replace(0, np.nan)
    ema_f = c.ewm(span=20, adjust=False, min_periods=10).mean()
    ema_s = c.ewm(span=50, adjust=False, min_periods=25).mean()
    f["emaSpreadZ"] = (ema_f - ema_s) / f["atr14"].replace(0, np.nan)
    f["effRatio"] = (c.diff(20).abs()
                     / c.diff().abs().rolling(20).sum().replace(0, np.nan))
    f["rsi14"] = _rsi(c)
    f["rsiSlope"] = f["rsi14"].diff(6)
    f["adx"] = _adx(tf)
    win = 20
    hh = tf["h"].rolling(win).max()
    ll = tf["l"].rolling(win).min()
    f["donPos"] = (c - ll) / (hh - ll).replace(0, np.nan)
    hh55 = tf["h"].rolling(55).max()
    ll55 = tf["l"].rolling(55).min()
    f["donPos55"] = (c - ll55) / (hh55 - ll55).replace(0, np.nan)
    f["distSma20Z"] = (c - c.rolling(20).mean()) / f["atr14"].replace(0, np.nan)
    f["runLen"] = _run_length(c)
    bw = 4 * ret1.rolling(20).std(ddof=1)
    bw_mu = bw.rolling(500, min_periods=100).mean()
    bw_sd = bw.rolling(500, min_periods=100).std(ddof=1)
    f["bwZ"] = (bw - bw_mu) / bw_sd.replace(0, np.nan)
    f["volOfVol"] = f["vol24"].rolling(24).std(ddof=1)
    f["accel"] = f["mom24"] - f["mom6"]
    piv = _pivot_features(tf, k=2 if minutes >= 60 else 1)
    for col in piv.columns:
        f[col] = piv[col]
    atr = f["atr14"].replace(0, np.nan)
    # proximity to the last confirmed swing high/low (0.1 ATR band)
    f["phNear"] = ((f["distPH"].abs() < 0.1 * atr)).astype("float32")
    f["plNear"] = ((f["distPL"].abs() < 0.1 * atr)).astype("float32")
    return f


# ---------------------------------------------------------------- PI-12

def pi12_features(m1: pd.DataFrame, m5: pd.DataFrame, m15: pd.DataFrame,
                  h1: pd.DataFrame, h4: pd.DataFrame,
                  dec_times: np.ndarray) -> pd.DataFrame:
    """Exact port of the PI-12 feature block (v2-prediction-dataset.cjs):
    12 M1/M5 closes (11 rets), 6 M15 (5 rets), 4 H1/H4 (3 rets), sample
    stdev; closed bars only at decision time."""
    def last_closed(ct: np.ndarray, D: np.ndarray) -> np.ndarray:
        return np.searchsorted(ct, D, side="right") - 1

    def mom_vol(tf: pd.DataFrame, ncloses: int, idx: np.ndarray,
                prefix: str, out: pd.DataFrame) -> None:
        c = tf["c"].to_numpy("float64")
        n = len(c)
        win = np.full((len(idx), ncloses), np.nan)
        for j in range(ncloses):
            src = np.clip(idx - (ncloses - 1) + j, 0, n - 1)
            win[:, j] = np.log(c[src])
        r = win[:, 1:] - win[:, :-1]
        out[f"{prefix}Mom"] = r.sum(axis=1)
        mu = r.mean(axis=1, keepdims=True)
        var = ((r - mu) ** 2).sum(axis=1) / (r.shape[1] - 1)
        out[f"{prefix}Vol"] = np.sqrt(var)

    D = dec_times
    out = pd.DataFrame(index=np.arange(len(D)))
    i1 = last_closed(m1["ct"].to_numpy(), D)
    i5 = last_closed(m5["ct"].to_numpy(), D)
    i15 = last_closed(m15["ct"].to_numpy(), D)
    ih1 = last_closed(h1["ct"].to_numpy(), D)
    ih4 = last_closed(h4["ct"].to_numpy(), D)
    mom_vol(m1, 12, i1, "m1", out)
    mom_vol(m5, 12, i5, "m5", out)
    mom_vol(m15, 6, i15, "m15", out)
    mom_vol(h1, 4, ih1, "h1", out)
    mom_vol(h4, 4, ih4, "h4", out)
    # m5RangePos over last 12 M5 bars, m5Body of last M5 bar
    h5 = m5["h"].to_numpy("float64"); l5 = m5["l"].to_numpy("float64")
    c5 = m5["c"].to_numpy("float64"); o5 = m5["o"].to_numpy("float64")
    n5 = len(m5)
    hi12 = np.full(len(D), np.nan); lo12 = np.full(len(D), np.nan)
    for j in range(12):
        src = np.clip(i5 - 11 + j, 0, n5 - 1)
        hi12 = np.fmax(hi12, np.where(i5 - 11 + j >= 0, h5[src], np.nan))
        lo12 = np.fmin(lo12, np.where(i5 - 11 + j >= 0, l5[src], np.nan))
    cc = c5[np.clip(i5, 0, n5 - 1)]
    rng12 = hi12 - lo12
    out["m5RangePos"] = np.where(rng12 > 0, (cc - lo12) / np.where(
        rng12 > 0, rng12, 1.0), 0.5)
    body = np.abs(c5[np.clip(i5, 0, n5 - 1)] - o5[np.clip(i5, 0, n5 - 1)])
    rng = h5[np.clip(i5, 0, n5 - 1)] - l5[np.clip(i5, 0, n5 - 1)]
    out["m5Body"] = body / np.where(rng > 0, rng, np.nan)
    return out


# ---------------------------------------------------------------- sessions

SESSION_PHASES = ("asia", "london", "ny", "overlap", "late")


def session_features(dec_times: np.ndarray) -> pd.DataFrame:
    """FF6: UTC-hour session phase, day-of-week, Friday proximity."""
    ts = pd.to_datetime(dec_times, unit="s", utc=True)
    hour = ts.hour.to_numpy() if hasattr(ts, "hour") else ts.dt.hour.to_numpy()
    dow = ts.dayofweek.to_numpy() if hasattr(ts, "dayofweek") \
        else ts.dt.dayofweek.to_numpy()
    out = pd.DataFrame(index=np.arange(len(dec_times)))
    out["hourSin"] = np.sin(2 * np.pi * hour / 24)
    out["hourCos"] = np.cos(2 * np.pi * hour / 24)
    for i, name in enumerate(SESSION_PHASES):
        if name == "asia":
            m = (hour >= 22) | (hour < 7)
        elif name == "london":
            m = (hour >= 7) & (hour < 12)
        elif name == "ny":
            m = (hour >= 12) & (hour < 16)
        elif name == "overlap":
            m = (hour >= 13) & (hour < 16)
        else:
            m = (hour >= 16) & (hour < 22)
        out[f"sess_{name}"] = m.astype("float32")
    for d in range(5):
        out[f"dow_{d}"] = (dow == d).astype("float32")
    # Friday-close proximity: hours to Fri 21:00 UTC
    dow_h = dow * 24 + hour
    out["friProx"] = np.clip(5 * 24 + 21 - dow_h, 0, 36)
    return out


# ---------------------------------------------------------------- event proxy

def event_proxy_features(m1: pd.DataFrame, dec_times: np.ndarray,
                         dec_idx: np.ndarray) -> pd.DataFrame:
    """FF9: data-derived volatility-burst proxy at US release anchors
    (12:30/13:30 UTC approximating 8:30/10:00 ET) plus generic bursts.
    Limitation: no external calendar; proxy only."""
    t = m1["t"].to_numpy()
    c = m1["c"].to_numpy("float64")
    r1 = pd.Series(np.log(c)).diff()
    sig = r1.rolling(1440, min_periods=300).std(ddof=1)
    z5 = (r1.rolling(5).sum().abs() / (sig * np.sqrt(5))).to_numpy()
    minute = (t // 60) % 60
    hh = (t // 3600) % 24
    anchor = ((hh == 12) & (minute == 35)) | ((hh == 13) & (minute == 35))
    burst_anchor = (z5 > 4) & anchor
    burst_any = z5 > 5
    # minutes since last burst (capped at 7 days), causal
    def mins_since(flag: np.ndarray) -> np.ndarray:
        idx = np.flatnonzero(flag)
        pos = np.searchsorted(idx, np.arange(len(flag)), side="right") - 1
        out = np.full(len(flag), 7 * 1440, dtype="float32")
        ok = pos >= 0
        out[ok] = (np.arange(len(flag))[ok] - idx[pos[ok]]) / 60.0
        return out
    out = pd.DataFrame(index=np.arange(len(dec_times)))
    out["evMinSinceAnchor"] = mins_since(burst_anchor)[dec_idx]
    out["evMinSinceAny"] = mins_since(burst_any)[dec_idx]
    # bursts in the last 24h (causal count)
    cnt = pd.Series(burst_any.astype("float64")).rolling(1440).sum()
    out["evBursts24h"] = cnt.to_numpy()[dec_idx]
    return out


# ---------------------------------------------------------------- assembly

def build_pair_features(m1: pd.DataFrame, dec_idx: np.ndarray,
                        cross_block: pd.DataFrame | None = None,
                        micro: bool = False) -> pd.DataFrame:
    """Assemble the SIG feature matrix for one pair's decision grid."""
    D = m1["ct"].to_numpy()[dec_idx]
    m5 = resample_tf(m1, 5)
    m15 = resample_tf(m1, 15)
    h1 = resample_tf(m1, 60)
    h4 = resample_tf(m1, 240)

    def gather(tf: pd.DataFrame, tf_f: pd.DataFrame) -> np.ndarray:
        ct = tf["ct"].to_numpy()
        j = np.searchsorted(ct, D, side="right") - 1
        j = np.clip(j, 0, len(tf) - 1)
        return j

    out = pd.DataFrame(index=np.arange(len(D)))
    out["decTime"] = D
    # PI-12 baseline block (exact port)
    pi = pi12_features(m1, m5, m15, h1, h4, D)
    for col in pi.columns:
        out[col] = pi[col].to_numpy()
    # H1 features
    f1 = compute_tf_features(h1, 60)
    j1 = gather(h1, f1)
    for col in f1.columns:
        out[f"h1_{col}"] = f1[col].to_numpy()[j1]
    # H4 features
    f4 = compute_tf_features(h4, 240)
    j4 = gather(h4, f4)
    for col in f4.columns:
        out[f"h4_{col}"] = f4[col].to_numpy()[j4]
    # session features (FF6)
    sess = session_features(D)
    for col in sess.columns:
        out[col] = sess[col].to_numpy()
    # event proxy (FF9)
    ev = event_proxy_features(m1, D, dec_idx)
    for col in ev.columns:
        out[col] = ev[col].to_numpy()
    # cross-currency block (FF5, pass 2)
    if cross_block is not None:
        for col in cross_block.columns:
            out[col] = cross_block[col].to_numpy()
    # micro block (FF10, optional H11 study)
    if micro:
        fm5 = compute_tf_features(m5, 5)
        jm5 = gather(m5, fm5)
        keep5 = ["mom", "mom6", "vol6", "donPos", "runLen"]
        for col in keep5:
            out[f"m5_{col}"] = fm5[col].to_numpy()[jm5]
        fm15 = compute_tf_features(m15, 15)
        jm15 = gather(m15, fm15)
        for col in ["mom", "vol6", "donPos"]:
            out[f"m15_{col}"] = fm15[col].to_numpy()[jm15]
        # tick-volume imbalance over last 24 M5 bars (2h)
        tv5 = m5["tv"].to_numpy("float64")
        c5 = m5["c"].to_numpy("float64")
        up = (c5 > np.roll(c5, 1)).astype("float64")
        upv = pd.Series(tv5 * up).rolling(24).sum().to_numpy()
        dnv = pd.Series(tv5 * (1 - up)).rolling(24).sum().to_numpy()
        tot = upv + dnv
        imb = (upv - dnv) / np.where(tot > 0, tot, np.nan)
        out["m5TvImb"] = imb[np.clip(jm5, 0, len(m5) - 1)]
        # M1 spread percentile (z-score vs trailing day)
        sp = m1["sp"].to_numpy("float64")
        sp_mu = pd.Series(sp).rolling(1440, min_periods=300).mean().to_numpy()
        sp_sd = pd.Series(sp).rolling(1440, min_periods=300).std(ddof=1).to_numpy()
        out["m1SpreadZ"] = (sp[dec_idx] - sp_mu[dec_idx]) / np.where(
            sp_sd[dec_idx] > 0, sp_sd[dec_idx], np.nan)
    return out


def cross_currency_features(h1_close_by_pair: dict, pair: str,
                            dec_times: np.ndarray) -> pd.DataFrame:
    """FF5: rolling 72h correlations vs the other five pairs, USD-strength
    index and currency-strength ranks (equal-weight log returns, 24 H1
    bars), EURUSD lead-lag. H1 closes are aligned with forward-fill of the
    last known close (causal; stale prices documented)."""
    others = [p for p in h1_close_by_pair if p != pair]
    # align on the union of H1 bar keys with ffill
    idx = None
    aligned = {}
    for p, tf in h1_close_by_pair.items():
        s = pd.Series(tf["c"].to_numpy("float64"),
                      index=tf["ct"].to_numpy())
        aligned[p] = s
        idx = s.index if idx is None else idx.union(s.index)
    mat = pd.DataFrame({p: aligned[p].reindex(idx).ffill()
                        for p in aligned}).dropna(how="all")
    rets = np.log(mat).diff()
    usd_sign = {"EURUSD": -1, "GBPUSD": -1, "AUDUSD": -1,
                "USDJPY": +1, "USDCAD": +1, "USDCHF": +1}
    other_cur = {"EURUSD": "EUR", "GBPUSD": "GBP", "AUDUSD": "AUD",
                 "USDJPY": "JPY", "USDCAD": "CAD", "USDCHF": "CHF"}
    usd_r = pd.DataFrame({p: usd_sign[p] * rets[p] for p in rets.columns})
    usd_idx = usd_r.mean(axis=1)
    # per-currency 24h strength
    cur_strength = {}
    for cur in ("EUR", "GBP", "AUD", "JPY", "CAD", "CHF"):
        comp = []
        for p in rets.columns:
            base, quote = p[:3], p[3:]
            if base == cur:
                comp.append(rets[p])
            elif quote == cur:
                comp.append(-rets[p])
        cur_strength[cur] = pd.concat(comp, axis=1).mean(axis=1)
    out = pd.DataFrame(index=np.arange(len(dec_times)))
    D = pd.Index(dec_times, name="D")
    # align feature series to decision times via searchsorted on bar close
    bar_ct = idx.to_numpy()
    j = np.searchsorted(bar_ct, dec_times, side="right") - 1
    j = np.clip(j, 0, len(bar_ct) - 1)
    for i, q in enumerate(sorted(others)):
        corr = rets[pair].rolling(72, min_periods=48).corr(rets[q])
        out[f"corr72_{i+1}"] = corr.to_numpy()[j]
    out["usdStr24"] = usd_idx.rolling(24).sum().to_numpy()[j]
    out["usdStr6"] = usd_idx.rolling(6).sum().to_numpy()[j]
    cur = other_cur[pair]
    cur24 = pd.DataFrame({k: v.rolling(24).sum()
                          for k, v in cur_strength.items()})
    cur24["USD"] = usd_idx.rolling(24).sum()
    ranks = cur24.rank(axis=1, ascending=False)
    out["curRank"] = ranks[cur].to_numpy()[j]
    out["usdRank"] = ranks["USD"].to_numpy()[j]
    out["curSpread"] = cur24[cur].to_numpy()[j] - cur24["USD"].to_numpy()[j]
    # EURUSD lead-lag (past returns of EURUSD — causal for every pair)
    er = rets["EURUSD"] if "EURUSD" in rets else pd.Series(
        np.nan, index=rets.index)
    out["eurLead1"] = er.shift(0).to_numpy()[j]
    out["eurLead6"] = er.rolling(6).sum().shift(1).to_numpy()[j]
    return out
