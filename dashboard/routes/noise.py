"""Station noise (PPSD) endpoints, read from output/6-noise (6-noise/noise.py).

dB values are 10*log10 of acceleration PSD in (m/s^2)^2/Hz, as the NLNM and
NHNM. Periods are clipped to 0.02-100 s. Days without data are omitted,
never zero-filled.
"""

from __future__ import annotations

import sqlite3
from datetime import date, datetime, timedelta, timezone

import numpy as np
from fastapi import APIRouter, HTTPException, Path, Query, Request

import dashboard.deps as deps
from dashboard.cache import etag_response, get_cached, set_cached
from lib import noise

router = APIRouter()

PERIOD_MIN_S, PERIOD_MAX_S = 0.02, 100.0
MAX_RANGE_DAYS = 366
CACHE_TTL_S = 300.0
TREND_WINDOW_DAYS = 7
TREND_MIN_DAYS = 4
STATION_RE = r"^[A-Z0-9]{1,2}\.[A-Z0-9]{1,5}$"
CHANNEL_RE = r"^[A-Z0-9]{3}$"
LOC_RE = r"^[A-Z0-9]{0,2}$"


def _db_path():
    return deps.NOISE_DIR / noise.DB_FILENAME


def _connect() -> sqlite3.Connection | None:
    db = _db_path()
    if not db.exists():
        return None
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=10)
    con.row_factory = sqlite3.Row
    return con


def _num(x, nd: int = 1):
    """JSON-safe rounded float (NaN/None -> None)."""
    if x is None:
        return None
    x = float(x)
    return None if np.isnan(x) else round(x, nd)


def _arr(a, nd: int = 1) -> list:
    return [_num(v, nd) for v in np.asarray(a, dtype=float)]


def _median(values) -> float | None:
    vals = [v for v in values if v is not None]
    return float(np.median(vals)) if vals else None


def _cached(request: Request, key: str, build):
    entry = get_cached(key, ttl=CACHE_TTL_S, watch_file=_db_path())
    if entry:
        return etag_response(entry.data, entry.etag, request)
    data = build()
    return etag_response(data, set_cached(key, data, watch_file=_db_path()), request)


def _broadband() -> dict[tuple[str, str], bool]:
    """Station -> broadband? Only a broadband sensor resolves the microseism band."""
    return {
        (s["network"], s["station"]): "broadband" in str(s.get("model", "")).lower()
        for s in deps.load_stations()
    }


def _sensor_type(cha: str, broadband: bool) -> str:
    """accelerometer (MEMS, *N?), broadband, or geophone (Raspberry Shake, ZLand)."""
    if noise.is_accelerometer(cha):
        return "accelerometer"
    return "broadband" if broadband else "geophone"


# ── 1. summary: one row per station (its vertical) ────────────────────


@router.get("/api/noise/summary")
def noise_summary(request: Request, days: int = Query(default=7, ge=1, le=90)):
    return _cached(request, f"noise:summary:{days}", lambda: _build_summary(days))


def _build_summary(days: int) -> dict:
    out = {
        "days": days,
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "latest_day": None,
        "stations": [],
    }
    con = _connect()
    if con is None:
        return out
    try:
        latest = con.execute("SELECT max(day) FROM noise_daily WHERE nseg > 0").fetchone()[0]
        if latest is None:
            return out
        end = date.fromisoformat(latest)
        span = max(days, 2 * TREND_WINDOW_DAYS)
        rows = con.execute(
            "SELECT * FROM noise_daily WHERE cha LIKE '__Z' AND day >= ? ORDER BY day",
            ((end - timedelta(days=span - 1)).isoformat(),),
        ).fetchall()
        last_days = {
            (r["net"], r["sta"], r["loc"], r["cha"]): r["last_day"]
            for r in con.execute(
                "SELECT net, sta, loc, cha, max(day) AS last_day FROM noise_daily "
                "WHERE cha LIKE '__Z' AND nseg > 0 GROUP BY net, sta, loc, cha"
            )
        }
    finally:
        con.close()
    out["latest_day"] = latest
    broadband = _broadband()
    first = (end - timedelta(days=days - 1)).isoformat()
    recent_from = (end - timedelta(days=TREND_WINDOW_DAYS - 1)).isoformat()
    prev_from = (end - timedelta(days=2 * TREND_WINDOW_DAYS - 1)).isoformat()
    groups: dict[tuple, list] = {}
    for r in rows:
        groups.setdefault((r["net"], r["sta"], r["loc"], r["cha"]), []).append(r)
    keys = sorted(set(groups) | set(last_days))
    # One row per station: an RS4D has a geophone (EHZ) and a MEMS
    # accelerometer (ENZ) vertical; the geophone is the noise that matters.
    has_velocity = {(k[0], k[1]) for k in keys if not noise.is_accelerometer(k[3])}
    keys = [k for k in keys if not (noise.is_accelerometer(k[3]) and (k[0], k[1]) in has_velocity)]
    for key in keys:
        net, sta, loc, cha = key
        rs = groups.get(key, [])
        window = [r for r in rs if r["day"] >= first]
        good = [r for r in window if r["nseg"] > 0]
        nseg = sum(r["nseg"] for r in good)
        pct = (
            sum(r["pct_above_nhnm"] * r["nseg"] for r in good if r["pct_above_nhnm"] is not None)
            / nseg
            if nseg
            else None
        )
        recent = [r["med_db_mid"] for r in rs if r["nseg"] > 0 and r["day"] >= recent_from]
        prev = [
            r["med_db_mid"]
            for r in rs
            if r["nseg"] > 0 and prev_from <= r["day"] < recent_from
        ]
        trend = None
        if len([v for v in recent if v is not None]) >= TREND_MIN_DAYS and len(
            [v for v in prev if v is not None]
        ) >= TREND_MIN_DAYS:
            trend = _median(recent) - _median(prev)
        newest = window[-1] if window else None
        out["stations"].append({
            "net": net, "sta": sta, "loc": loc, "cha": cha,
            "sensor_type": _sensor_type(cha, broadband.get((net, sta), False)),
            "sensor_long_period_valid": broadband.get((net, sta), False)
            and not noise.is_accelerometer(cha),
            "nseg": nseg,
            "days_with_data": len(good),
            "med_db_short": _num(_median(r["med_db_short"] for r in good)),
            "med_db_mid": _num(_median(r["med_db_mid"] for r in good)),
            "med_db_micro": _num(_median(r["med_db_micro"] for r in good)),
            "pct_above_nhnm": _num(pct, 3),
            "trend_db": _num(trend),
            "status": newest["status"] if newest else "gap",
            "status_reason": (
                newest["status_reason"] if newest else f"no data in the last {days} day(s)"
            ),
            "status_day": newest["day"] if newest else None,
            "last_day": last_days.get(key),
        })  # fmt: skip
    return out


# ── 2. PPSD over a date range ─────────────────────────────────────────


def _channel_files(net: str, sta: str, cha: str, loc: str | None, first: date, last: date):
    """(day, path) of the channel's .npz files in [first, last], one location."""
    pattern = f"{net}.{sta}.{'*' if loc is None else loc}.{cha}.npz"
    found: dict[str, list] = {}
    d = first
    while d <= last:
        for path in noise.day_dir(deps.NOISE_DIR, d).glob(pattern):
            found.setdefault(path.name.split(".")[2], []).append((d, path))
        d += timedelta(days=1)
    if not found:
        return None, []
    if len(found) > 1:
        raise HTTPException(
            status_code=400, detail=f"several locations ({', '.join(sorted(found))}); give ?loc="
        )
    (loc_found, files), = found.items()
    return loc_found, files


def _latest_day(net: str, sta: str, cha: str, loc: str | None) -> date | None:
    con = _connect()
    if con is None:
        return None
    try:
        q = "SELECT max(day) FROM noise_daily WHERE net=? AND sta=? AND cha=? AND nseg > 0"
        args = [net, sta, cha]
        if loc is not None:
            q += " AND loc=?"
            args.append(loc)
        day = con.execute(q, args).fetchone()[0]
    finally:
        con.close()
    return date.fromisoformat(day) if day else None


def _range(net, sta, cha, loc, start: str | None, end: str | None, default_days: int):
    try:
        last = date.fromisoformat(end) if end else _latest_day(net, sta, cha, loc)
        if last is None:
            raise HTTPException(status_code=404, detail=f"no noise data for {net}.{sta} {cha}")
        first = date.fromisoformat(start) if start else last - timedelta(days=default_days - 1)
    except ValueError:
        raise HTTPException(status_code=400, detail="dates must be YYYY-MM-DD") from None
    if first > last:
        raise HTTPException(status_code=400, detail="start is after end")
    if (last - first).days + 1 > MAX_RANGE_DAYS:
        raise HTTPException(status_code=400, detail=f"at most {MAX_RANGE_DAYS} days")
    return first, last


def _split(station: str) -> tuple[str, str]:
    net, sta = station.split(".")
    return net, sta


def _period_mask(periods: np.ndarray) -> np.ndarray:
    return (periods >= PERIOD_MIN_S * 0.999) & (periods <= PERIOD_MAX_S * 1.001)


@router.get("/api/noise/{station}/{cha}")
def noise_ppsd(
    request: Request,
    station: str = Path(pattern=STATION_RE),
    cha: str = Path(pattern=CHANNEL_RE),
    start: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$"),
    end: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$"),
    loc: str | None = Query(default=None, pattern=LOC_RE),
):
    """PPSD histogram and percentiles summed over [start, end] (default: last 7 days)."""
    net, sta = _split(station)
    first, last = _range(net, sta, cha, loc, start, end, default_days=7)
    key = f"noise:ppsd:{station}:{cha}:{loc}:{first}:{last}"
    return _cached(request, key, lambda: _build_ppsd(net, sta, cha, loc, first, last))


def _build_ppsd(net, sta, cha, loc, first: date, last: date) -> dict:
    loc_found, files = _channel_files(net, sta, cha, loc, first, last)
    hist = None
    psds, days_used = [], []
    periods = db_edges = None
    for day, path in files:
        d = noise.load_day(path)
        if not len(d["psd"]):
            continue
        periods, db_edges = d["periods"], d["db_edges"]
        hist = d["hist"].astype(np.int64) if hist is None else hist + d["hist"]
        psds.append(d["psd"])
        days_used.append(day.isoformat())
    if hist is None:
        raise HTTPException(
            status_code=404, detail=f"no noise data for {net}.{sta} {cha} {first}..{last}"
        )
    keep = _period_mask(periods)
    periods, hist = periods[keep], hist[keep]
    psd = np.concatenate(psds)[:, keep].astype(np.float64)
    centers = (db_edges[:-1] + db_edges[1:]) / 2
    mode = np.where(hist.sum(axis=1) > 0, centers[hist.argmax(axis=1)], np.nan)
    p10, p50, p90 = np.percentile(psd, [10, 50, 90], axis=0)
    nlnm, nhnm = noise.noise_models(periods)
    return {
        "net": net, "sta": sta, "loc": loc_found, "cha": cha,
        "start": first.isoformat(), "end": last.isoformat(), "days_used": days_used,
        "nseg": int(psd.shape[0]),
        "periods": _arr(periods, 4),
        "db_bins": _arr(centers, 1),
        "hist": hist.astype(int).tolist(),
        "mode": _arr(mode), "median": _arr(p50), "p10": _arr(p10), "p90": _arr(p90),
        "nlnm": _arr(nlnm), "nhnm": _arr(nhnm),
    }  # fmt: skip


# ── 3. daily median spectra (period-by-day heatmap) ──────────────────


@router.get("/api/noise/{station}/{cha}/daily")
def noise_daily(
    request: Request,
    station: str = Path(pattern=STATION_RE),
    cha: str = Path(pattern=CHANNEL_RE),
    days: int = Query(default=30, ge=1, le=MAX_RANGE_DAYS),
    end: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$"),
    loc: str | None = Query(default=None, pattern=LOC_RE),
):
    """Median PSD per day over the `days` days ending `end` (default: latest day)."""
    net, sta = _split(station)
    first, last = _range(net, sta, cha, loc, None, end, default_days=days)
    key = f"noise:daily:{station}:{cha}:{loc}:{first}:{last}"
    return _cached(request, key, lambda: _build_daily(net, sta, cha, loc, first, last))


def _build_daily(net, sta, cha, loc, first: date, last: date) -> dict:
    loc_found, files = _channel_files(net, sta, cha, loc, first, last)
    periods, out_days, rows, nsegs = None, [], [], []
    for day, path in files:
        d = noise.load_day(path)
        if not len(d["psd"]):
            continue
        keep = _period_mask(d["periods"])
        periods = d["periods"][keep]
        rows.append(_arr(np.median(d["psd"][:, keep], axis=0)))
        out_days.append(day.isoformat())
        nsegs.append(int(d["psd"].shape[0]))
    if periods is None:
        raise HTTPException(
            status_code=404, detail=f"no noise data for {net}.{sta} {cha} {first}..{last}"
        )
    return {
        "net": net, "sta": sta, "loc": loc_found, "cha": cha,
        "periods": _arr(periods, 4), "days": out_days, "median_db": rows, "nseg": nsegs,
    }  # fmt: skip
