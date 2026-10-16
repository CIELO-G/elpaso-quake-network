"""Dashboard station add/retire routes (dashboard/routes/station_admin.py)."""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import dashboard.deps as deps
import dashboard.routes.station_admin as sa

ROOT = Path(__file__).resolve().parents[1]
NEW = {"network": "AM", "station": "R9999", "lat": 31.90, "lon": -106.45, "elev_m": 1200.0,
       "model": "RS3D", "start_date": "2026-11-01"}  # fmt: skip


def wait_for_jobs(jobs: sa.GridJobs, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while jobs._running and time.monotonic() < deadline:
        time.sleep(0.02)
    assert not jobs._running


@pytest.fixture
def env(tmp_path, monkeypatch):
    stations = tmp_path / "stations.json"
    stations.write_text((ROOT / "stations.json").read_text())
    status = tmp_path / "pipeline_status.json"
    status.write_text(json.dumps({"pipeline": {"status": "waiting"}}))
    monkeypatch.setattr(deps, "STATIONS_FILE", stations)
    monkeypatch.setattr(deps, "STATUS_FILE", status)
    monkeypatch.setattr(sa, "orchestrator_idle", lambda f, now: "waiting" in Path(f).read_text())
    monkeypatch.setattr(sa, "check_fdsn", lambda entry: ["EHZ", "EHN", "EHE"])
    resets = []
    monkeypatch.setattr(sa.locators, "reset_locators", lambda: resets.append(1))
    jobs = sa.GridJobs([sys.executable, "-c", "print('grids built')"])
    monkeypatch.setattr(sa, "grid_jobs", jobs)
    app = FastAPI()
    app.include_router(sa.router)
    return TestClient(app), stations, status, jobs, resets


def stations_in(path: Path) -> list[str]:
    return [s["station"] for s in json.loads(path.read_text())]


# ── add ───────────────────────────────────────────────────────────────


def test_add_previews_by_default_and_writes_nothing(env):
    client, stations, *_ = env
    before = stations.read_text()
    r = client.post("/api/stations", json=NEW)
    assert r.status_code == 200 and r.json()["dry_run"] is True
    assert r.json()["station"]["channels"] == "EH?"
    assert stations.read_text() == before


def test_add_writes_the_entry_and_rebuilds_grids_in_the_background(env):
    client, stations, _, jobs, resets = env
    r = client.post("/api/stations", json={**NEW, "dry_run": False})
    assert r.status_code == 200, r.text
    assert r.json()["grids"] == "started" and r.json()["fdsn_channels"] == ["EHZ", "EHN", "EHE"]
    assert stations_in(stations)[-1] == "R9999"
    wait_for_jobs(jobs)
    job = client.get("/api/stations/jobs").json()["jobs"][-1]
    assert job["state"] == "done" and job["stations"] == ["AM.R9999"]
    assert "grids built" in job["log_tail"] and resets == [1]


@pytest.mark.parametrize(
    "change, code, says",
    [
        ({"station": "RDB14"}, 409, "already in stations.json"),
        ({"lat": 33.5}, 400, "outside the study area"),
        ({"station": "r-9"}, 422, ""),
    ],
)
def test_add_refusals(env, change, code, says):
    client, stations, *_ = env
    before = stations.read_text()
    r = client.post("/api/stations", json={**NEW, **change, "dry_run": False})
    assert r.status_code == code and says in r.text
    assert stations.read_text() == before


def test_add_is_refused_while_the_pipeline_runs(env):
    client, stations, status, *_ = env
    status.write_text(json.dumps({"pipeline": {"status": "running"}}))
    before = stations.read_text()
    assert client.post("/api/stations", json={**NEW, "dry_run": False}).status_code == 423
    assert client.post("/api/stations", json=NEW).status_code == 200  # a preview is fine
    assert stations.read_text() == before


def test_a_station_the_fdsn_server_does_not_know_is_refused(env, monkeypatch):
    client, stations, *_ = env

    def unknown(entry):
        raise sa.StationRejected("https://data.raspberryshake.org has no AM.R9999")

    monkeypatch.setattr(sa, "check_fdsn", unknown)
    before = stations.read_text()
    r = client.post("/api/stations", json={**NEW, "dry_run": False})
    assert r.status_code == 400 and "has no AM.R9999" in r.text
    assert stations.read_text() == before


def test_body_must_be_json(env):
    client, *_ = env
    r = client.post(
        "/api/stations", content=json.dumps(NEW), headers={"content-type": "text/plain"}
    )
    assert r.status_code in (415, 422)  # FastAPI or the route refuses it; never written


# ── retire ────────────────────────────────────────────────────────────


def test_retire_previews_then_writes(env):
    client, stations, *_ = env
    before = stations.read_text()
    r = client.post("/api/stations/R9070/retire", json={"end_date": "2026-12-31"})
    assert r.status_code == 200 and r.json()["station"]["end_date"] == "2026-12-31"
    assert stations.read_text() == before
    r = client.post("/api/stations/R9070/retire", json={"end_date": "2026-12-31", "dry_run": False})
    assert r.status_code == 200
    entry = next(s for s in json.loads(stations.read_text()) if s["station"] == "R9070")
    assert entry["end_date"] == "2026-12-31"


def test_retire_refusals(env):
    client, *_ = env
    assert (
        client.post("/api/stations/NOPE1/retire", json={"end_date": "2026-12-31"}).status_code
        == 404
    )
    r = client.post("/api/stations/R9070/retire", json={"end_date": "1999-01-01"})
    assert r.status_code == 400  # before its start_date


# ── grid jobs ─────────────────────────────────────────────────────────


def test_a_station_added_during_a_rebuild_gets_one_more_rebuild(monkeypatch):
    monkeypatch.setattr(sa.locators, "reset_locators", lambda: None)
    jobs = sa.GridJobs([sys.executable, "-c", "import time; time.sleep(0.3)"])
    assert jobs.request("AM.R0001") == "started"
    assert jobs.request("AM.R0002") == "queued"
    assert jobs.request("AM.R0003") == "queued"
    wait_for_jobs(jobs)
    assert [j["stations"] for j in jobs.snapshot()] == [["AM.R0001"], ["AM.R0002", "AM.R0003"]]
    assert all(j["state"] == "done" for j in jobs.snapshot())


def test_a_failed_rebuild_is_reported(monkeypatch):
    resets = []
    monkeypatch.setattr(sa.locators, "reset_locators", lambda: resets.append(1))
    jobs = sa.GridJobs([sys.executable, "-c", "import sys; print('no grid'); sys.exit(3)"])
    jobs.request("AM.R0001")
    wait_for_jobs(jobs)
    job = jobs.snapshot()[-1]
    assert job["state"] == "failed" and "no grid" in job["log_tail"] and resets == []
