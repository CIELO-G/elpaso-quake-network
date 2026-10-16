"""3-detection/phaseno/backfill.py: day selection and staying out of the pipeline's way."""

from __future__ import annotations

import importlib.util
import json
import logging
import sys
from datetime import date, datetime, timezone
from pathlib import Path

import pytest

from lib.pipeline_state import orchestrator_idle

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "3-detection/phaseno"))
_spec = importlib.util.spec_from_file_location(
    "phaseno_backfill", ROOT / "3-detection/phaseno/backfill.py"
)
bf = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bf)

LOG = logging.getLogger("test_phaseno_backfill")


def utc(s: str) -> datetime:
    return datetime.fromisoformat(s).replace(tzinfo=timezone.utc)


def status(tmp_path: Path, state: str) -> Path:
    f = tmp_path / "pipeline_status.json"
    f.write_text(json.dumps({"pipeline": {"status": state}}))
    return f


@pytest.mark.parametrize(
    "state, now, idle",
    [
        ("waiting", "2026-10-16T18:00:00", True),
        ("running", "2026-10-16T18:00:00", False),
        ("waiting", "2026-10-16T01:50:00", False),  # nightly run at 02:00 is near
        ("waiting", "2026-10-16T01:44:59", True),
        ("waiting", "2026-10-16T02:00:00", True),  # run has started: status says so
    ],
)
def test_idle_only_when_waiting_and_not_just_before_the_nightly_run(tmp_path, state, now, idle):
    assert orchestrator_idle(status(tmp_path, state), utc(now)) is idle


def test_unreadable_status_counts_as_busy(tmp_path):
    (tmp_path / "pipeline_status.json").write_text("{")
    assert not orchestrator_idle(tmp_path / "pipeline_status.json", utc("2026-10-16T18:00:00"))
    assert not orchestrator_idle(tmp_path / "missing.json", utc("2026-10-16T18:00:00"))


def test_pending_days_have_phasenet_events_and_no_additions_newest_first(tmp_path):
    def touch(p: Path) -> None:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("x\n")

    out = tmp_path / "output"
    for j in (159, 160, 161):
        touch(out / f"4-events/2026/{j}/2026.{j}.events.csv")
    touch(out / "phaseno/4-additions/2026/160/2026.160.events.csv")  # done already
    config = {
        "raw_dir": str(out / "1-raw"),
        "primary_dir": str(out),
        "output_dir": str(out / "phaseno"),
    }
    days = bf.pending_days(date(2026, 6, 7), date(2026, 6, 12), config)
    assert days == [date(2026, 6, 10), date(2026, 6, 8)]


def test_waits_for_the_pipeline_then_runs_and_reports_failures(tmp_path):
    f = status(tmp_path, "running")
    slept, ran = [], []

    def sleep(s):
        slept.append(s)
        f.write_text(json.dumps({"pipeline": {"status": "waiting"}}))

    def run_day(day, config, **kw):
        ran.append(day)
        if day == date(2026, 6, 8):
            raise bf.step.DayFailed("boom")
        return 1

    failed = bf.backfill([date(2026, 6, 9), date(2026, 6, 8)], {}, LOG, status_file=f,
                         clock=lambda: utc("2026-10-16T18:00:00"), sleep=sleep,
                         run_day=run_day)  # fmt: skip
    assert slept == [bf.POLL_S]  # waited once, while "running"
    assert ran == [date(2026, 6, 9), date(2026, 6, 8)]
    assert failed == [date(2026, 6, 8)]
