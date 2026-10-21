"""Station noise: lib/noise.py, the 6-noise step and the /api/noise routes."""

from __future__ import annotations

import importlib.util
import logging
from concurrent.futures import Future
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pytest
from fastapi import FastAPI
from obspy import Trace, UTCDateTime
from starlette.testclient import TestClient

import dashboard.deps as deps
import dashboard.routes.noise as noise_routes
from lib import noise

ROOT = Path(__file__).resolve().parents[1]
PERIODS = np.logspace(np.log10(0.02), np.log10(600), 40)


def load_step():
    spec = importlib.util.spec_from_file_location("noise_step", ROOT / "6-noise" / "noise.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def flat_psd(level_db: float, nseg: int = 47) -> np.ndarray:
    return np.full((nseg, PERIODS.size), level_db, dtype=np.float32)


GOOD = {"npts": 8_640_000, "mad": 500.0, "clip_fraction": 0.0}


# ── lib/noise ─────────────────────────────────────────────────────────


def test_histogram_counts_each_segment_once_per_period():
    psd = np.array([[-120.2, -60.0], [-120.7, -250.0], [-119.5, -49.0]], dtype=np.float32)
    hist = noise.histogram(psd)
    assert hist.shape == (2, 150)
    assert hist[0, 79] == 2 and hist[0, 80] == 1  # -121..-120 twice, -120..-119 once
    assert hist[1].sum() == 1  # -250 and -49 fall outside -200..-50


def test_filled_gaps_are_cut_out_of_a_trace():
    x = np.ones(1000, dtype=np.int32)
    x[300:500] = 0  # a filled gap
    x[700:710] = 0  # short zero run: real data
    tr = Trace(x, header={"sampling_rate": 100.0, "starttime": UTCDateTime(2026, 1, 1)})
    pieces = noise.split_zero_runs(tr)
    assert [p.stats.npts for p in pieces] == [300, 500]
    assert pieces[1].stats.starttime == UTCDateTime(2026, 1, 1) + 5.0


@pytest.mark.parametrize(
    "level, stats, nseg, accel, status",
    [
        (-130, GOOD, 47, False, "ok"),
        (-60, GOOD, 47, False, "noisy"),  # above the NHNM everywhere
        (-60, GOOD, 47, True, "ok"),  # MEMS self-noise is not "noisy"
        (-130, GOOD, 5, False, "gap"),
        (-130, {**GOOD, "mad": 0.0}, 47, False, "dead"),
        (-130, {**GOOD, "clip_fraction": 0.01}, 47, False, "clipped"),
    ],
)
def test_status(level, stats, nseg, accel, status):
    s = noise.summarise(PERIODS, flat_psd(level, nseg), stats, accelerometer=accel)
    assert s["status"] == status and (status == "ok") == (s["status_reason"] == "")


def test_band_medians_and_nhnm_fraction():
    psd = flat_psd(-130.0)
    short = (PERIODS >= 0.05) & (PERIODS <= 0.2)
    psd[:, short] = -90.0
    s = noise.summarise(PERIODS, psd, GOOD)
    assert s["nseg"] == 47
    assert s["med_db_short"] == pytest.approx(-90.0)
    assert s["med_db_mid"] == pytest.approx(-130.0, abs=40)  # band edge shares a bin
    assert s["med_db_micro"] == pytest.approx(-130.0)
    assert 0 < s["pct_above_nhnm"] < 0.5
    assert noise.summarise(PERIODS, flat_psd(-130, 0), GOOD)["med_db_mid"] is None


def test_noise_models_are_nan_outside_their_range():
    nlnm, nhnm = noise.noise_models(np.array([0.01, 1.0, 1e6]))
    assert np.isnan(nlnm[0]) and np.isnan(nhnm[2])
    assert -170 < nlnm[1] < -160 and nhnm[1] > nlnm[1]


def test_accelerometer_channels():
    assert noise.is_accelerometer("ENZ") and not noise.is_accelerometer("EHZ")
    assert not noise.is_accelerometer("GPZ")


# ── the step ──────────────────────────────────────────────────────────


class InlinePool:
    """Runs submitted work at once, in this process."""

    def submit(self, fn, *args):
        fut = Future()
        try:
            fut.set_result(fn(*args))
        except Exception as exc:  # noqa: BLE001
            fut.set_exception(exc)
        return fut


@pytest.fixture
def step_env(tmp_path, monkeypatch):
    step = load_step()
    day = date(2026, 10, 18)
    raw = tmp_path / "raw" / "2026" / "291"
    raw.mkdir(parents=True)
    meta = tmp_path / "meta"
    meta.mkdir()
    for name in ("AM.R0001.00.EHZ", "AM.R0001.00.ENZ", "AM.NOXML.00.EHZ"):
        (raw / f"{name}.2026.291.mseed").write_bytes(b"x")
    (meta / "AM.R0001.xml").write_text("<x/>")
    config = {"raw_dir": str(tmp_path / "raw"), "metadata_dir": str(meta),
              "noise_dir": str(tmp_path / "noise")}  # fmt: skip
    calls = []

    def fake_work(mseed, xml, out):
        calls.append(Path(mseed).name)
        Path(out).parent.mkdir(parents=True, exist_ok=True)
        Path(out).write_bytes(b"npz")
        accel = "ENZ" in mseed
        return noise.summarise(PERIODS, flat_psd(-60), GOOD, accelerometer=accel)

    monkeypatch.setattr(step, "_work", fake_work)
    return step, day, config, calls, tmp_path


def test_step_computes_each_channel_once_and_skips_stations_without_xml(step_env, caplog):
    step, day, config, calls, tmp = step_env
    log = logging.getLogger("t")
    with caplog.at_level(logging.WARNING):
        assert step.run_day(day, config, InlinePool(), log) == (2, 0)
    assert "AM.NOXML.00.EHZ" in caplog.text and "no StationXML" in caplog.text
    assert step.run_day(day, config, InlinePool(), log) == (0, 0)  # current: skipped
    assert step.run_day(day, config, InlinePool(), log, force=True) == (2, 0)
    con = noise.connect(tmp / "noise" / noise.DB_FILENAME)
    rows = dict(con.execute("SELECT cha, status FROM noise_daily").fetchall())
    assert rows == {"EHZ": "noisy", "ENZ": "ok"}


def test_step_recomputes_a_refetched_day(step_env):
    step, day, config, calls, tmp = step_env
    log = logging.getLogger("t")
    step.run_day(day, config, InlinePool(), log)
    mseed = tmp / "raw" / "2026" / "291" / "AM.R0001.00.EHZ.2026.291.mseed"
    out = noise.npz_path(tmp / "noise", day, noise.ChannelId.from_mseed(mseed))
    later = out.stat().st_mtime + 10
    import os

    os.utime(mseed, (later, later))
    calls.clear()
    assert step.run_day(day, config, InlinePool(), log) == (1, 0)
    assert calls == [mseed.name]


def test_a_failing_channel_is_counted_not_fatal(step_env, monkeypatch):
    step, day, config, *_ = step_env

    def boom(mseed, xml, out):
        raise ValueError("bad record")

    monkeypatch.setattr(step, "_work", boom)
    assert step.run_day(day, config, InlinePool(), logging.getLogger("t")) == (0, 2)


def test_step_day_range():
    step = load_step()
    assert step._days("2026-10-18", "2026-10-18") == [date(2026, 10, 18)]
    assert len(step._days("2026-10-01", "2026-10-08")) == 7


# ── the routes ────────────────────────────────────────────────────────

END = date(2026, 10, 18)


def write_day(noise_dir, day, chan, level, nseg=47, status="ok"):
    psd = flat_psd(level, nseg)
    noise.save_day(
        noise.npz_path(noise_dir, day, chan),
        {"periods": PERIODS, "psd": psd, "times": np.arange(nseg, dtype=np.int64),
         "mad": 100.0, "clip_fraction": 0.0, "npts": 1},
    )  # fmt: skip
    summary = noise.summarise(PERIODS, psd, GOOD)
    summary["status"] = status
    con = noise.connect(noise_dir / noise.DB_FILENAME)
    noise.upsert(con, chan, day, summary)
    con.commit()
    con.close()


@pytest.fixture
def api(tmp_path, monkeypatch):
    noise_dir = tmp_path / "6-noise"
    monkeypatch.setattr(deps, "NOISE_DIR", noise_dir)
    monkeypatch.setattr(
        deps, "load_stations",
        lambda: [{"network": "EP", "station": "KIDD", "model": "broadband"},
                 {"network": "AM", "station": "R0001", "model": "RS3D"}],
    )  # fmt: skip
    from dashboard import cache

    cache.clear_all()
    app = FastAPI()
    app.include_router(noise_routes.router)
    return TestClient(app), noise_dir


def test_summary_when_nothing_is_computed_yet(api):
    client, _ = api
    r = client.get("/api/noise/summary")
    assert r.status_code == 200 and r.json()["stations"] == []


def test_summary_rows_trend_and_status(api):
    client, noise_dir = api
    z = noise.ChannelId("AM", "R0001", "00", "EHZ")
    for i in range(14):  # previous week -130 dB, last week -120 dB
        write_day(noise_dir, END - timedelta(days=i), z, -120.0 if i < 7 else -130.0)
    write_day(noise_dir, END, noise.ChannelId("AM", "R0001", "00", "EHN"), -100.0)
    write_day(noise_dir, END, noise.ChannelId("AM", "R0001", "00", "ENZ"), -70.0)  # RS4D MEMS
    write_day(noise_dir, END - timedelta(days=1), noise.ChannelId("EP", "KIDD", "", "HHZ"),
              -150.0, nseg=3, status="gap")  # fmt: skip
    body = client.get("/api/noise/summary?days=7").json()
    assert body["latest_day"] == END.isoformat()
    rows = {r["sta"]: r for r in body["stations"]}
    assert len(body["stations"]) == 2 and set(rows) == {"R0001", "KIDD"}  # one vertical each
    assert rows["R0001"]["cha"] == "EHZ"
    r = rows["R0001"]
    assert r["days_with_data"] == 7 and r["nseg"] == 7 * 47
    assert r["med_db_micro"] == -120.0 and r["trend_db"] == 10.0
    assert r["sensor_type"] == "geophone" and r["sensor_long_period_valid"] is False
    k = rows["KIDD"]
    assert k["status"] == "gap" and k["trend_db"] is None and k["loc"] == ""
    assert k["sensor_type"] == "broadband" and k["sensor_long_period_valid"] is True


def test_ppsd_sums_days_and_clips_periods(api):
    client, noise_dir = api
    z = noise.ChannelId("AM", "R0001", "00", "EHZ")
    write_day(noise_dir, END, z, -120.0)
    write_day(noise_dir, END - timedelta(days=2), z, -130.0, nseg=10)
    r = client.get(f"/api/noise/AM.R0001/EHZ?start={END - timedelta(days=6)}&end={END}")
    assert r.status_code == 200
    body = r.json()
    assert body["days_used"] == [str(END - timedelta(days=2)), str(END)]
    assert body["nseg"] == 57 and body["loc"] == "00"
    assert min(body["periods"]) >= 0.02 and max(body["periods"]) <= 100.0
    assert len(body["hist"]) == len(body["periods"]) and len(body["hist"][0]) == 150
    assert sum(body["hist"][10]) == 57
    assert body["mode"][10] == -119.5 and body["p10"][10] == -130.0
    assert body["nlnm"][0] is None  # NLNM starts at 0.1 s
    assert client.get(r.request.url, headers={"if-none-match": r.headers["etag"]}).status_code == 304
    # default range: the 7 days ending at the channel's latest day
    assert client.get("/api/noise/AM.R0001/EHZ").json()["days_used"] == body["days_used"]


def test_daily_rows_omit_missing_days(api):
    client, noise_dir = api
    z = noise.ChannelId("AM", "R0001", "00", "EHZ")
    write_day(noise_dir, END, z, -120.0)
    write_day(noise_dir, END - timedelta(days=3), z, -125.0)
    body = client.get("/api/noise/AM.R0001/EHZ/daily?days=30").json()
    assert body["days"] == [str(END - timedelta(days=3)), str(END)]
    assert body["median_db"][0][5] == -125.0 and body["nseg"] == [47, 47]


def test_route_refusals(api):
    client, noise_dir = api
    write_day(noise_dir, END, noise.ChannelId("AM", "R0001", "00", "EHZ"), -120.0)
    write_day(noise_dir, END, noise.ChannelId("AM", "R0001", "10", "EHZ"), -120.0)
    assert client.get("/api/noise/AM.NOPE/EHZ").status_code == 404
    assert client.get("/api/noise/bad/EHZ").status_code == 422
    assert client.get("/api/noise/AM.R0001/EHZ?start=2026-10-19&end=2026-10-01").status_code == 400
    r = client.get("/api/noise/AM.R0001/EHZ")
    assert r.status_code == 400 and "give ?loc=" in r.text
    assert client.get("/api/noise/AM.R0001/EHZ?loc=10").json()["loc"] == "10"
    assert client.get("/api/noise/AM.R0001/EHZ?start=2025-01-01&end=2026-10-18").status_code == 400
