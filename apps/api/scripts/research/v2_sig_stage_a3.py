#!/usr/bin/env python3
"""
V2 SIG Stage A-3 (dev-only): H13 sequence models (GRU, TCN) and H14
regime-conditioned ensemble, on the same fixed purged folds as Stage A.

H13: per-decision input = last 24 hourly steps of a compact causal
feature vector (H1 log-return, ATR-normalised high/low range, log tick
volume) — built directly from the M1 corpus; GRU(hidden=32) and a small
causal TCN with fixed hyperparameters (no search), 5 epochs, Adam 1e-3.
Pre-registered comparison: OOF AUC vs B2 (logistic on SIG features).
H14: regime-conditioned logistic mixture — regime tag from causal
TRAIN-fold terciles of h1_atrRatio x trend/chop median split of
h1_effRatio; logistic per regime; OOF AUC vs B2.
"""

from __future__ import annotations

import json
import sys

import numpy as np

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_sig_stage_a as A
import v2_sig_stage_a2 as A2

from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

OUT = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"
SEQ_LEN = 24
EPOCHS = 5
BATCH = 512


def build_sequences(horizon: int):
    """Compact causal hourly sequences + decision-row metadata per pair."""
    seqs, ylist, tlist, pids, feats_head = [], [], [], [], None
    for pi, pair in enumerate(A.PAIRS):
        d = np.load(f"{A.DS}/{pair}/{pair}.npz", allow_pickle=True)
        key = f"L{horizon}_"
        ret = d[f"{key}ret"]
        pt = d[f"{key}partition"].astype(str)
        keep = np.isfinite(ret) & (pt == "dev")
        dec_idx = d[f"{key}dec_idx"][keep]
        times = d[f"{key}dec_time"][keep]
        import pandas as pd
        import v2_sig_features as feat
        m1 = core.load_pair_m1("/home/z/my-project/data/m1", pair)
        h1 = feat.resample_tf(m1, 60)
        lc = np.log(h1["c"].to_numpy("float64"))
        r1 = np.diff(lc, prepend=lc[0])
        tr = feat._true_range(h1).to_numpy() / h1["c"].to_numpy("float64")
        tv = np.log1p(h1["tv"].to_numpy("float64"))
        tv = (tv - np.nanmean(tv)) / (np.nanstd(tv) + 1e-9)
        step = np.column_stack([r1, tr, tv])  # (T, 3)
        ct = h1["ct"].to_numpy()
        j = np.searchsorted(ct, times, side="right") - 1
        win = np.full((len(times), SEQ_LEN, 3), np.nan)
        for k in range(SEQ_LEN):
            src = np.clip(j - (SEQ_LEN - 1) + k, 0, len(step) - 1)
            okmask = (j - (SEQ_LEN - 1) + k) >= 0
            win[:, k, 0] = np.where(okmask, step[src, 0], np.nan)
            win[:, k, 1] = np.where(okmask, step[src, 1], np.nan)
            win[:, k, 2] = np.where(okmask, step[src, 2], np.nan)
        seqs.append(win)
        ylist.append((ret[keep] > 0).astype(int))
        tlist.append(times)
        pids.append(np.full(len(times), pi))
        del m1
        print(f"[seq {pair}] rows={len(times)}", flush=True)
    return (np.vstack(seqs), np.concatenate(ylist), np.concatenate(tlist),
            np.concatenate(pids))


def run_gru(Xtr, ytr, Xva, yva, kind="gru"):
    import torch
    import torch.nn as nn
    torch.manual_seed(core.SIG_SEED)
    torch.set_num_threads(2)

    class GRU(nn.Module):
        def __init__(self):
            super().__init__()
            self.rnn = nn.GRU(3, 32, batch_first=True)
            self.head = nn.Linear(32, 1)

        def forward(self, x):
            out, _ = self.rnn(x)
            return self.head(out[:, -1])

    class TCN(nn.Module):
        def __init__(self):
            super().__init__()
            ch = 3
            layers = []
            for dil in (1, 2, 4, 8):
                layers.append(nn.Conv1d(ch, 16, kernel_size=3, padding=dil,
                                        dilation=dil))
                layers.append(nn.ReLU())
                ch = 16
            self.body = nn.Sequential(*layers)
            self.head = nn.Linear(16, 1)

        def forward(self, x):  # x: (B, T, 3)
            z = x.permute(0, 2, 1)
            z = self.body(z)
            z = z[:, :, -1]  # causal: last step only
            return self.head(z)

    net = GRU() if kind == "gru" else TCN()
    # nan -> 0 (sequence padding), plus nan mask channel handled implicitly
    Xtr = np.nan_to_num(Xtr, nan=0.0).astype("float32")
    Xva = np.nan_to_num(Xva, nan=0.0).astype("float32")
    xt = torch.tensor(Xtr)
    yt = torch.tensor(ytr.astype("float32"))
    opt = torch.optim.Adam(net.parameters(), lr=1e-3)
    lossf = nn.BCEWithLogitsLoss()
    n = len(xt)
    for ep in range(EPOCHS):
        perm = torch.randperm(n)
        for i in range(0, n, BATCH):
            idx = perm[i:i + BATCH]
            opt.zero_grad()
            loss = lossf(net(xt[idx]).squeeze(-1), yt[idx])
            loss.backward()
            opt.step()
    with torch.no_grad():
        pv = torch.sigmoid(net(torch.tensor(Xva)).squeeze(-1)).numpy()
    return pv


def main() -> int:
    horizon = int(sys.argv[1]) if len(sys.argv) > 1 else 240
    S, y, times, pid = build_sequences(horizon)
    folds = A.purged_folds(times)
    res = {"scenario": "SIG_STAGE_A3", "horizon": horizon,
           "devRows": int(len(y)), "seed": core.SIG_SEED,
           "seqLen": SEQ_LEN, "epochs": EPOCHS}

    # H13 GRU / TCN
    for kind in ("gru", "tcn"):
        oof = np.zeros(len(y))
        for tr, va in folds:
            oof[va] = run_gru(S[tr], y[tr], S[va], y[va], kind)
        auc = core.auc_score(y, oof)
        res[f"H13_{kind}"] = {"auc": auc}
        print(f"H13 {kind}: OOF AUC={auc:.4f}", flush=True)

    # H14 regime-conditioned logistic mixture
    feats, X, _, _, times2, _ = A.load_pool(horizon)
    folds2 = A.purged_folds(times2)
    ia = feats.index("h1_atrRatio")
    ie = feats.index("h1_effRatio")
    oof = np.zeros(len(y))
    for tr, va in folds2:
        imp = SimpleImputer(strategy="median").fit(X[tr])
        atr_tr = imp.transform(X[tr])[:, ia]
        eff_tr = imp.transform(X[tr])[:, ie]
        q = np.nanquantile(atr_tr, [1 / 3, 2 / 3])
        med = np.nanmedian(eff_tr)
        atr_va = imp.transform(X[va])[:, ia]
        eff_va = imp.transform(X[va])[:, ie]
        reg_tr = np.searchsorted(q, atr_tr) * 2 + (eff_tr > med)
        reg_va = np.searchsorted(q, atr_va) * 2 + (eff_va > med)
        for r in range(6):
            mtr = reg_tr == r
            mva = reg_va == r
            if mtr.sum() < 200 or mva.sum() == 0:
                # fallback: global logistic
                g = A.make_logistic()
                g.fit(imp.transform(X[tr]), y[tr])
                oof[va[mva]] = g.predict_proba(imp.transform(X[va[mva]]))[:, 1]
                continue
            m = Pipeline([("sc", StandardScaler()),
                          ("lr", LogisticRegression(C=1.0, max_iter=1000,
                                                    random_state=core.SIG_SEED))])
            m.fit(imp.transform(X[tr])[mtr], y[tr][mtr])
            oof[va[mva]] = m.predict_proba(
                imp.transform(X[va[mva]]))[:, 1]
    auc = core.auc_score(y, oof)
    res["H14_regime_ensemble"] = {"auc": auc}
    print(f"H14 regime ensemble: OOF AUC={auc:.4f}", flush=True)

    with open(f"{OUT}/sig-stage-a3-h{horizon}.json", "w") as f:
        json.dump(res, f, indent=1)
    print("saved:", f"{OUT}/sig-stage-a3-h{horizon}.json", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
