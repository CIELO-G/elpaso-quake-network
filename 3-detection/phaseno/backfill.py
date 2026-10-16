"""Run PhaseNO over past days without getting in the pipeline's way.

Picks, associates and merges one day at a time (step.run_day), newest first,
for days that have PhaseNet events but no PhaseNO additions yet. Before each
day it waits until the orchestrator is idle: pipeline_status.json says
"waiting" and the nightly run (DATA_LATENCY_HOURS after UTC midnight) is more
than QUIET_BEFORE_RUN away. A day takes 4-7 minutes, so one started outside
that window is done before the run begins. The pipeline's catalog step adds
each backfilled day's events on its next run (each day once).

Stop it any time (Ctrl-C, SIGTERM); running it again resumes where it left off.

    python 3-detection/phaseno/backfill.py --start 2025-09-07 --end 2026-10-16
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections.abc import Callable
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[1])]

import step  # noqa: E402

from lib.config import load_config  # noqa: E402
from lib.constants import DATA_LATENCY_HOURS  # noqa: E402
from lib.logger import setup_logging  # noqa: E402

STATUS_FILE = step.ROOT / "output" / "pipeline_status.json"
QUIET_BEFORE_RUN = timedelta(minutes=15)
POLL_S = 60.0


def orchestrator_idle(status_file: Path, now: datetime) -> bool:
    """True when the pipeline is waiting and its nightly run is not about to start."""
    try:
        status = json.loads(Path(status_file).read_text())["pipeline"]["status"]
    except (OSError, ValueError, KeyError, TypeError):
        return False  # unknown state: do not compete with it
    nightly = now.replace(hour=DATA_LATENCY_HOURS, minute=0, second=0, microsecond=0)
    if nightly - QUIET_BEFORE_RUN <= now < nightly:
        return False
    return bool(status == "waiting")


def pending_days(first: date, last: date, config: dict) -> list[date]:
    """Days in [first, last) with PhaseNet events and no PhaseNO additions, newest first."""
    out = []
    for day in reversed(step._days(first.isoformat(), last.isoformat())):
        p = step.DayPaths(day.year, day.timetuple().tm_yday, Path(config["raw_dir"]),
                          Path(config["primary_dir"]), Path(config["output_dir"]))  # fmt: skip
        if p.primary_events().exists() and not p.additions().exists():
            out.append(day)
    return out


def backfill(
    days: list[date],
    config: dict,
    logger,
    *,
    status_file: Path = STATUS_FILE,
    clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    sleep: Callable[[float], None] = time.sleep,
    run_day: Callable[..., int] = step.run_day,
) -> list[date]:
    """Run each day when the orchestrator is idle; returns the days that failed."""
    failed = []
    for n, day in enumerate(days, 1):
        if not orchestrator_idle(status_file, clock()):
            logger.info("Pipeline busy or its nightly run is near; waiting")
            while not orchestrator_idle(status_file, clock()):
                sleep(POLL_S)
        try:
            added = run_day(day, config, force=False, debug=False, logger=logger)
            logger.info("[%d/%d] %s: %d event(s) added", n, len(days), day, added)
        except step.DayFailed as exc:
            logger.error("[%d/%d] %s: %s", n, len(days), day, exc)
            failed.append(day)
    return failed


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--config", default=str(HERE / "config.yaml"))
    ap.add_argument("--start", required=True, help="First day (YYYY-MM-DD)")
    ap.add_argument("--end", required=True, help="Day after the last (exclusive)")
    args = ap.parse_args(argv)
    config = load_config(args.config, defaults=step.DEFAULTS)
    logger = setup_logging("phaseno_backfill", config)
    days = pending_days(date.fromisoformat(args.start), date.fromisoformat(args.end), config)
    logger.info("PhaseNO backfill: %d day(s) to do, %s .. %s", len(days),
                days[-1] if days else "-", days[0] if days else "-")  # fmt: skip
    failed = backfill(days, config, logger)
    if failed:
        logger.error("Failed %d day(s): %s", len(failed), ", ".join(d.isoformat() for d in failed))
        return 1
    logger.info("Backfill done")
    return 0


if __name__ == "__main__":
    sys.exit(main())
