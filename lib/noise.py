"""Station noise: daily PPSDs (McNamara & Buland 2004) and their summary.

One channel-day of raw counts (output/1-raw) and the station's StationXML
(output/1-metadata) give hourly PSDs via ``obspy.signal.PPSD``. Each
channel-day is stored as an .npz under output/6-noise/<year>/<jday>/ and
summarised as one row of the SQLite table ``noise_daily`` in
output/6-noise/noise.db, which the dashboard's /api/noise routes read.

dB values are 10*log10 of acceleration PSD in (m/s^2)^2/Hz, the units of
Peterson's NLNM/NHNM (``obspy.signal.spectral_estimation.get_nlnm``).

Status of a channel-day, first match wins:
  dead     raw counts nearly constant (MAD < 1 count)
  clipped  > 0.1 % of samples within 1 % of the digitizer's full scale
  gap      fewer than MIN_SEGMENTS hourly segments (< ~6 h usable data)
  noisy    more than half of the 0.1-10 s PSD values above the NHNM
           (not for accelerometers, *N? channels: MEMS self-noise is
           always above it)
  ok
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from datetime import date, datetime, timezone
from pathlib import Path

import numpy as np

NOISE_DIRNAME = "6-noise"
DB_FILENAME = "noise.db"

# PPSD settings agreed with the dashboard (Frontend session, 2026-10-20).
PPSD_LENGTH_S = 3600
OVERLAP = 0.5
SMOOTHING_OCTAVES = 1.0
STEP_OCTAVES = 0.125
DB_BINS = (-200.0, -50.0, 1.0)
DB_EDGES = np.arange(DB_BINS[0], DB_BINS[1] + DB_BINS[2] / 2, DB_BINS[2])

# Summary bands (s): high-frequency cultural, mid, microseism.
BANDS = {"short": (0.05, 0.2), "mid": (0.2, 1.0), "micro": (2.0, 10.0)}
NHNM_BAND = (0.1, 10.0)

MIN_SEGMENTS = 12
DEAD_MAD_COUNTS = 1.0
FULL_SCALE_COUNTS = 2**23  # 24-bit digitizers (Raspberry Shake, ZLand, KIDD)
CLIP_LEVEL = 0.99
CLIP_FRACTION = 0.001
NOISY_FRACTION = 0.5
ZERO_RUN_SAMPLES = 100  # a run of exact zeros this long is a filled gap, not data

SCHEMA = """
CREATE TABLE IF NOT EXISTS noise_daily (
    net TEXT NOT NULL, sta TEXT NOT NULL, loc TEXT NOT NULL, cha TEXT NOT NULL,
    day TEXT NOT NULL,
    nseg INTEGER NOT NULL,
    med_db_short REAL, med_db_mid REAL, med_db_micro REAL,
    pct_above_nhnm REAL,
    status TEXT NOT NULL, status_reason TEXT NOT NULL,
    computed_at TEXT NOT NULL,
    PRIMARY KEY (net, sta, loc, cha, day)
)
"""
COLUMNS = ("net", "sta", "loc", "cha", "day", "nseg", "med_db_short", "med_db_mid",
           "med_db_micro", "pct_above_nhnm", "status", "status_reason", "computed_at")  # fmt: skip


@dataclass(frozen=True)
class ChannelId:
    net: str
    sta: str
    loc: str
    cha: str

    @property
    def seed(self) -> str:
        return f"{self.net}.{self.sta}.{self.loc}.{self.cha}"

    @classmethod
    def from_mseed(cls, path: Path) -> ChannelId:
        """From a raw file name NET.STA.LOC.CHA.YYYY.JJJ.mseed."""
        net, sta, loc, cha = Path(path).name.split(".")[:4]
        return cls(net, sta, loc, cha)


def day_dir(noise_dir: Path, day: date) -> Path:
    return Path(noise_dir) / f"{day.year}" / f"{day.timetuple().tm_yday:03d}"


def npz_path(noise_dir: Path, day: date, chan: ChannelId) -> Path:
    return day_dir(noise_dir, day) / f"{chan.seed}.npz"


# ── noise models ──────────────────────────────────────────────────────


def noise_models(periods: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """NLNM and NHNM (dB) at `periods`; NaN outside the models' period range."""
    from obspy.signal.spectral_estimation import get_nhnm, get_nlnm

    out = []
    for p_model, db_model in (get_nlnm(), get_nhnm()):
        order = np.argsort(p_model)
        lp, db = np.log10(p_model[order]), db_model[order]
        out.append(np.interp(np.log10(periods), lp, db, left=np.nan, right=np.nan))
    return out[0], out[1]


# ── raw-count checks ──────────────────────────────────────────────────


def split_zero_runs(trace, min_run: int = ZERO_RUN_SAMPLES) -> list:
    """The trace with runs of exact zeros (filled gaps) cut out."""
    x = trace.data
    z = np.concatenate(([0], (x == 0).astype(np.int8), [0]))
    edges = np.flatnonzero(np.diff(z))
    starts, ends = edges[::2], edges[1::2]
    keep = [(s, e) for s, e in zip(starts, ends) if e - s >= min_run]
    if not keep:
        return [trace]
    pieces, prev = [], 0
    dt = trace.stats.delta
    for s, e in keep + [(len(x), len(x))]:
        if s - prev > 0:
            piece = trace.copy()
            piece.data = x[prev:s].copy()
            piece.stats.starttime = trace.stats.starttime + prev * dt
            pieces.append(piece)
        prev = e
    return pieces


def count_stats(traces) -> dict:
    """MAD and clipped fraction of the raw counts (filled gaps removed)."""
    x = np.concatenate([np.asarray(t.data, dtype=np.float64) for t in traces]) if traces else np.array([])
    if x.size == 0:
        return {"npts": 0, "mad": 0.0, "clip_fraction": 0.0}
    mad = float(np.median(np.abs(x - np.median(x))))
    clipped = float(np.mean(np.abs(x) >= CLIP_LEVEL * FULL_SCALE_COUNTS))
    return {"npts": int(x.size), "mad": mad, "clip_fraction": clipped}


# ── one channel-day ───────────────────────────────────────────────────


def compute_channel_day(mseed: Path, inventory) -> dict:
    """PPSD of one raw channel-day file. Returns the arrays and count stats."""
    from obspy import Stream, read
    from obspy.signal import PPSD

    st = read(str(mseed))
    st.merge(method=-1)  # join contiguous records; real gaps stay separate traces
    traces = [piece for tr in st.split() for piece in split_zero_runs(tr)]
    stats = count_stats(traces)
    ppsd = PPSD(
        traces[0].stats if traces else st[0].stats,
        metadata=inventory,
        ppsd_length=PPSD_LENGTH_S,
        overlap=OVERLAP,
        period_smoothing_width_octaves=SMOOTHING_OCTAVES,
        period_step_octaves=STEP_OCTAVES,
        db_bins=DB_BINS,
        skip_on_gaps=True,
    )
    if traces:
        ppsd.add(Stream(traces))
    periods = np.asarray(ppsd.period_bin_centers, dtype=np.float64)
    psd = (
        np.asarray(ppsd.psd_values, dtype=np.float32)
        if len(ppsd.times_processed)
        else np.empty((0, periods.size), dtype=np.float32)
    )
    times = np.array([int(t.timestamp) for t in ppsd.times_processed], dtype=np.int64)
    return {"periods": periods, "psd": psd, "times": times, **stats}


def histogram(psd: np.ndarray) -> np.ndarray:
    """Counts per (period, dB bin) of segment PSDs; rows = periods."""
    hist = np.zeros((psd.shape[1], DB_EDGES.size - 1), dtype=np.int32)
    if psd.shape[0]:
        idx = np.clip(np.searchsorted(DB_EDGES, psd, side="right") - 1, 0, DB_EDGES.size - 2)
        inside = (psd >= DB_EDGES[0]) & (psd < DB_EDGES[-1])
        for j in range(psd.shape[1]):
            hist[j] = np.bincount(idx[inside[:, j], j], minlength=hist.shape[1])
    return hist


def is_accelerometer(cha: str) -> bool:
    """SEED instrument code N (e.g. ENZ on a Raspberry Shake 4D)."""
    return len(cha) == 3 and cha[1] == "N"


def summarise(
    periods: np.ndarray, psd: np.ndarray, stats: dict, accelerometer: bool = False
) -> dict:
    """Band medians, NHNM exceedance and status of one channel-day."""
    out: dict = {"nseg": int(psd.shape[0])}
    for name, (lo, hi) in BANDS.items():
        sel = (periods >= lo) & (periods <= hi)
        out[f"med_db_{name}"] = (
            float(np.median(psd[:, sel].mean(axis=1))) if psd.shape[0] and sel.any() else None
        )
    _, nhnm = noise_models(periods)
    sel = (periods >= NHNM_BAND[0]) & (periods <= NHNM_BAND[1]) & ~np.isnan(nhnm)
    if psd.shape[0] and sel.any():
        out["pct_above_nhnm"] = float(np.mean(psd[:, sel] > nhnm[sel]))
    else:
        out["pct_above_nhnm"] = None
    out["status"], out["status_reason"] = classify(out, stats, accelerometer)
    return out


def classify(summary: dict, stats: dict, accelerometer: bool = False) -> tuple[str, str]:
    if stats["npts"] and stats["mad"] < DEAD_MAD_COUNTS:
        return "dead", f"raw counts nearly constant (MAD {stats['mad']:.2f} counts)"
    if stats["clip_fraction"] > CLIP_FRACTION:
        return "clipped", f"{100 * stats['clip_fraction']:.2f}% of samples at full scale"
    if summary["nseg"] < MIN_SEGMENTS:
        return "gap", f"{summary['nseg']} of 47 hourly segments usable"
    if not accelerometer and (summary["pct_above_nhnm"] or 0) > NOISY_FRACTION:
        return "noisy", f"{100 * summary['pct_above_nhnm']:.0f}% of 0.1-10 s above NHNM"
    return "ok", ""


def save_day(path: Path, result: dict) -> None:
    from lib.atomic_io import atomic_replace

    path.parent.mkdir(parents=True, exist_ok=True)
    with atomic_replace(path) as tmp, open(tmp, "wb") as fh:
        np.savez_compressed(
            fh,
            periods=result["periods"],
            db_edges=DB_EDGES,
            hist=histogram(result["psd"]),
            psd=result["psd"],
            times=result["times"],
            mad=result["mad"],
            clip_fraction=result["clip_fraction"],
            npts=result["npts"],
        )


def load_day(path: Path) -> dict:
    with np.load(path) as z:
        return {k: z[k] for k in z.files}


# ── SQLite summary table ──────────────────────────────────────────────


def connect(db_path: Path) -> sqlite3.Connection:
    Path(db_path).parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(db_path), timeout=30)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute(SCHEMA)
    return con


def upsert(con: sqlite3.Connection, chan: ChannelId, day: date, summary: dict) -> None:
    row = {
        "net": chan.net, "sta": chan.sta, "loc": chan.loc, "cha": chan.cha,
        "day": day.isoformat(), **{k: summary.get(k) for k in COLUMNS[5:12]},
        "computed_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }  # fmt: skip
    con.execute(
        f"INSERT OR REPLACE INTO noise_daily ({', '.join(COLUMNS)}) "
        f"VALUES ({', '.join('?' * len(COLUMNS))})",
        [row[c] for c in COLUMNS],
    )
