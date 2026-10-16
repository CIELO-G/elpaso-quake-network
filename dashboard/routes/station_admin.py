"""Add and retire stations from the dashboard (wraps lib/station_admin.py).

Both routes preview by default (``dry_run`` true): they validate and return
the entry that would be written. With ``dry_run: false`` they write
stations.json, which every pipeline stage reads when it starts, so they are
refused (423) unless the orchestrator is idle and its nightly run is not
about to start. A new station also needs the NLLoc travel-time grids rebuilt;
that takes minutes and runs as a background job (``GET /api/stations/jobs``).
When it finishes the dashboard's relocators are rebuilt, so they include the
new station.

Bodies must be JSON: a cross-site HTML form cannot send that without a CORS
preflight, so a browser holding the dashboard's Basic-auth login cannot be
made to post here by another page.
"""

from __future__ import annotations

import logging
import subprocess
import threading
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

import dashboard.deps as deps
from dashboard import locators
from lib.pipeline_state import orchestrator_idle
from lib.station_admin import (
    GRID_COMMAND,
    StationExists,
    StationNotFound,
    StationRejected,
    build_entry,
    check_fdsn,
    load_stations,
    set_end_date,
    write_stations,
)

router = APIRouter()
log = logging.getLogger("dashboard.station_admin")

# One writer of stations.json at a time within this process (the CLI is the
# only other writer, run by hand).
_write_lock = threading.Lock()


class AddStation(BaseModel):
    network: str = Field(pattern=r"^[A-Z0-9]{1,2}$")
    station: str = Field(pattern=r"^[A-Z0-9]{1,5}$")
    lat: float
    lon: float
    elev_m: float
    model: str
    start_date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    location: str = "00"
    channels: str | None = None
    sample_rate: float = 100.0
    fdsnws_url: str | None = None
    dry_run: bool = True


class RetireStation(BaseModel):
    end_date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    network: str | None = None
    dry_run: bool = True


# ── grid rebuild job ──────────────────────────────────────────────────


class GridJobs:
    """Runs the NLLoc grid rebuild in a thread, one at a time.

    A station added while a rebuild runs sets ``pending``; the runner then
    rebuilds again so the grids cover every station written so far.
    """

    def __init__(self, command: list[str]):
        self.command = command
        self.jobs: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._running = False
        self._pending: list[str] = []

    def request(self, station: str) -> str:
        """Ask for a rebuild covering `station`; returns "started" or "queued"."""
        with self._lock:
            self._pending.append(station)
            if self._running:
                return "queued"
            self._running = True
        threading.Thread(target=self._run, name="nlloc-grids", daemon=True).start()
        return "started"

    def _run(self) -> None:
        while True:
            with self._lock:
                if not self._pending:
                    self._running = False
                    return
                stations, self._pending = self._pending, []
                job: dict[str, Any] = {
                    "kind": "nlloc_grids", "stations": stations, "state": "running",
                    "started_at": _now(), "finished_at": None, "log_tail": "",
                }  # fmt: skip
                self.jobs.append(job)
            try:
                done = subprocess.run(
                    self.command, cwd=deps.ROOT, capture_output=True, text=True, check=False
                )
                job["state"] = "done" if done.returncode == 0 else "failed"
                job["log_tail"] = (done.stdout + done.stderr)[-2000:]
            except Exception as exc:  # noqa: BLE001 - report, never kill the thread silently
                job["state"], job["log_tail"] = "failed", repr(exc)
            job["finished_at"] = _now()
            log.info("NLLoc grid rebuild for %s: %s", ", ".join(stations), job["state"])
            if job["state"] == "done":
                locators.reset_locators()

    def snapshot(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(j) for j in self.jobs[-20:]]


grid_jobs = GridJobs(GRID_COMMAND)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ── routes ────────────────────────────────────────────────────────────


def _require_json(request: Request) -> None:
    if request.headers.get("content-type", "").split(";")[0].strip() != "application/json":
        raise HTTPException(status_code=415, detail="send the body as application/json")


def _require_idle() -> None:
    if not orchestrator_idle(deps.STATUS_FILE, datetime.now(timezone.utc)):
        raise HTTPException(
            status_code=423,
            detail="The pipeline is running or its nightly run is about to start; try again later.",
        )


@router.post("/api/stations")
def add_station(body: AddStation, request: Request):
    """Validate a new station; unless dry_run, check FDSN, write it and rebuild grids."""
    _require_json(request)
    if not body.dry_run:
        _require_idle()
    with _write_lock:
        stations = load_stations(deps.STATIONS_FILE)
        try:
            entry, warnings = build_entry(
                stations, network=body.network, station=body.station, lat=body.lat,
                lon=body.lon, elev_m=body.elev_m, model=body.model,
                start_date=body.start_date, location=body.location, channels=body.channels,
                sample_rate=body.sample_rate, fdsnws_url=body.fdsnws_url,
            )  # fmt: skip
            if body.dry_run:
                return {"ok": True, "dry_run": True, "station": entry, "warnings": warnings}
            channels = check_fdsn(entry)
        except StationExists as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from None
        except StationRejected as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from None
        write_stations(stations + [entry], deps.STATIONS_FILE)
    log.warning("Station %s.%s added from the dashboard", entry["network"], entry["station"])
    grids = grid_jobs.request(f"{entry['network']}.{entry['station']}")
    return {
        "ok": True, "dry_run": False, "station": entry, "warnings": warnings,
        "fdsn_channels": channels, "grids": grids,
    }  # fmt: skip


@router.post("/api/stations/{station}/retire")
def retire_station(station: str, body: RetireStation, request: Request):
    """Set a station's end_date (its last day of data); unless dry_run, write it."""
    _require_json(request)
    if not body.dry_run:
        _require_idle()
    with _write_lock:
        stations = load_stations(deps.STATIONS_FILE)
        try:
            entry = set_end_date(stations, station, body.end_date, body.network)
        except StationNotFound as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from None
        except StationRejected as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from None
        if not body.dry_run:
            write_stations(stations, deps.STATIONS_FILE)
            log.warning("Station %s.%s retired from the dashboard (end_date %s)",
                        entry["network"], entry["station"], body.end_date)  # fmt: skip
    return {"ok": True, "dry_run": body.dry_run, "station": entry}


@router.get("/api/stations/jobs")
def station_jobs():
    """The last 20 grid rebuilds, oldest first."""
    return {"jobs": grid_jobs.snapshot()}
