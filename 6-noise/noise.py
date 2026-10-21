#!/usr/bin/env python3
"""Station noise: a PPSD per channel-day (lib/noise.py).

Optional pipeline step, run right after ingest (it needs only raw counts and
StationXML; the "6" names its output folder, not its place in the run). For
each day and every raw channel file it writes

    output/6-noise/<year>/<jday>/<net>.<sta>.<loc>.<cha>.npz
    one row of noise_daily in output/6-noise/noise.db

A channel-day is skipped when its .npz is newer than the raw file, so a
re-fetched partial day is recomputed and nothing else is. Channels of a
station with no StationXML are skipped with a warning (not a failure).
Exit 1 when any channel failed; the orchestrator alerts and the day still
completes.

Usage (project root, elpaso-quake env):
    python 6-noise/noise.py --config 6-noise/config.yaml --start 2026-10-19 --end 2026-10-20
    # fill the archive, waiting whenever the pipeline is busy:
    python 6-noise/noise.py --config 6-noise/config.yaml --start 2021-06-01 --end 2026-10-20 \\
        --wait-idle --workers 8
"""

from __future__ import annotations

import argparse
import sys
import time
import warnings
from concurrent.futures import ProcessPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from lib import noise  # noqa: E402
from lib.config import load_config  # noqa: E402
from lib.logger import setup_logging  # noqa: E402
from lib.pipeline_state import STATUS_FILENAME, orchestrator_idle  # noqa: E402

DEFAULTS = {
    "enabled": False,
    "raw_dir": "output/1-raw",
    "metadata_dir": "output/1-metadata",
    "noise_dir": "output/6-noise",
    "workers": 6,
    "log_dir": "logs",
    "log_max_bytes": 10485760,
    "log_backup_count": 5,
}
STATUS_FILE = ROOT / "output" / STATUS_FILENAME
POLL_S = 60.0


def _path(value: str) -> Path:
    p = Path(value)
    return p if p.is_absolute() else ROOT / p


def _days(start: str, end: str) -> list[date]:
    """Days in [start, end); a single date means that one day."""
    first, last = date.fromisoformat(start[:10]), date.fromisoformat(end[:10])
    if last <= first:
        last = first + timedelta(days=1)
    return [first + timedelta(days=i) for i in range((last - first).days)]


def raw_files(raw_dir: Path, day: date) -> list[Path]:
    d = raw_dir / f"{day.year}" / f"{day.timetuple().tm_yday:03d}"
    return sorted(d.glob("*.mseed")) if d.is_dir() else []


def is_current(out: Path, mseed: Path) -> bool:
    return out.exists() and out.stat().st_mtime >= mseed.stat().st_mtime


@lru_cache(maxsize=128)
def _inventory(xml: str):
    from obspy import read_inventory

    return read_inventory(xml)


def _work(mseed: str, xml: str, out: str) -> dict:
    """One channel-day, in a worker process: compute, save, summarise."""
    # PPSD warns for every trace shorter than an hour; the segment count says it.
    warnings.filterwarnings("ignore", message="Trace is shorter than this PPSD")
    result = noise.compute_channel_day(Path(mseed), _inventory(xml))
    noise.save_day(Path(out), result)
    stats = {k: result[k] for k in ("npts", "mad", "clip_fraction")}
    accel = noise.is_accelerometer(noise.ChannelId.from_mseed(Path(mseed)).cha)
    return noise.summarise(result["periods"], result["psd"], stats, accelerometer=accel)


def run_day(day: date, config: dict, pool, logger, force: bool = False) -> tuple[int, int]:
    """Compute the day's channels; returns (done, failed)."""
    raw_dir, meta_dir = _path(config["raw_dir"]), _path(config["metadata_dir"])
    noise_dir = _path(config["noise_dir"])
    jobs = {}
    for mseed in raw_files(raw_dir, day):
        chan = noise.ChannelId.from_mseed(mseed)
        out = noise.npz_path(noise_dir, day, chan)
        if not force and is_current(out, mseed):
            continue
        xml = meta_dir / f"{chan.net}.{chan.sta}.xml"
        if not xml.exists():
            logger.warning("%s %s: no StationXML (%s); skipped", day, chan.seed, xml.name)
            continue
        jobs[pool.submit(_work, str(mseed), str(xml), str(out))] = chan
    if not jobs:
        return 0, 0
    done = failed = 0
    con = noise.connect(noise_dir / noise.DB_FILENAME)
    try:
        for fut in as_completed(jobs):
            chan = jobs[fut]
            try:
                summary = fut.result()
            except Exception as exc:  # noqa: BLE001 - one bad file must not stop the day
                logger.error("%s %s: %s", day, chan.seed, exc)
                failed += 1
                continue
            noise.upsert(con, chan, day, summary)
            done += 1
            if summary["status"] != "ok":
                logger.info("%s %s: %s (%s)", day, chan.seed, summary["status"],
                            summary["status_reason"])  # fmt: skip
        con.commit()
    finally:
        con.close()
    return done, failed


def wait_until_idle(logger, status_file: Path = STATUS_FILE, sleep=time.sleep) -> None:
    now = lambda: datetime.now(timezone.utc)  # noqa: E731
    if orchestrator_idle(status_file, now()):
        return
    logger.info("Pipeline busy or its nightly run is near; waiting")
    while not orchestrator_idle(status_file, now()):
        sleep(POLL_S)


def parse_args(argv=None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Station noise PPSDs per channel-day")
    ap.add_argument("--config", required=True, help="Path to YAML configuration file")
    ap.add_argument("--start", required=True, help="First day (YYYY-MM-DD)")
    ap.add_argument("--end", required=True, help="Day after the last (exclusive)")
    ap.add_argument("--force", action="store_true", help="Recompute current channel-days")
    ap.add_argument("--debug", action="store_true", help="Enable debug-level logging")
    ap.add_argument("--workers", type=int, help="Worker processes (default: config)")
    ap.add_argument("--wait-idle", action="store_true",
                    help="Before each day wait until the pipeline is idle (backfill)")  # fmt: skip
    return ap.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv)
    config = load_config(args.config, defaults=DEFAULTS)
    logger = setup_logging("noise", config, debug=args.debug)
    days = _days(args.start, args.end)
    if args.wait_idle:
        days = days[::-1]  # newest first, like the PhaseNO backfill
    workers = args.workers or int(config["workers"])
    total_done = total_failed = 0
    t0 = time.monotonic()
    with ProcessPoolExecutor(max_workers=workers) as pool:
        for n, day in enumerate(days, 1):
            if args.wait_idle:
                wait_until_idle(logger)
            done, failed = run_day(day, config, pool, logger, force=args.force)
            total_done += done
            total_failed += failed
            if done or failed or len(days) == 1:
                logger.info("[%d/%d] %s: %d channel(s) computed, %d failed",
                            n, len(days), day, done, failed)  # fmt: skip
    logger.info("Noise: %d channel-day(s) in %.0f s, %d failed",
                total_done, time.monotonic() - t0, total_failed)  # fmt: skip
    return 1 if total_failed else 0


if __name__ == "__main__":
    sys.exit(main())
