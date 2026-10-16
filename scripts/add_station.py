#!/usr/bin/env python
"""Add or retire a station in stations.json, safely (review item B9).

Everything a new station needs, in one command, each step validated:

  add      build the entry (instrument block copied from an existing station
           of the same model), validate it (dates, instrument, channel layout,
           inside the study area), confirm the station exists on its FDSN
           server, write stations.json, rebuild the NLLoc travel-time grids,
           and print what happens next.
  retire   set end_date on an existing station (its history stays usable).

Nothing needs restarting: the dashboard reloads stations.json when it
changes, and the orchestrator and every stage read it at the start of each
run. The NLLoc grid rebuild is the one slow step (a few minutes).

Usage
-----
    python scripts/add_station.py add --network AM --station R1234 \\
        --lat 31.90 --lon -106.45 --elev 1200 --model RS3D --start-date 2026-11-01

    python scripts/add_station.py retire --station R5912 --end-date 2026-02-23

    # Preview only
    python scripts/add_station.py add ... --dry-run

See RUNBOOK.md for the full procedure (backfill, what to check after).
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from lib.station_admin import (  # noqa: E402
    GRID_COMMAND,
    StationAdminError,
    build_entry,
    check_fdsn,
    load_stations,
    set_end_date,
    write_stations,
)

STATIONS_FILE = ROOT / "stations.json"


def _write(stations: list[dict], dry_run: bool) -> None:
    if dry_run:
        print(f"[dry-run] would write {STATIONS_FILE} ({len(stations)} stations)")
        return
    write_stations(stations, STATIONS_FILE)
    print(f"Wrote {STATIONS_FILE} ({len(stations)} stations)")


def _build_grids(dry_run: bool) -> None:
    if dry_run:
        print(f"[dry-run] would run: {' '.join(GRID_COMMAND)}")
        return
    print("Rebuilding NLLoc travel-time grids (a few minutes) ...")
    subprocess.run(GRID_COMMAND, check=True, cwd=ROOT)


def cmd_add(args: argparse.Namespace) -> None:
    stations = load_stations(STATIONS_FILE)
    try:
        entry, warnings = build_entry(
            stations, network=args.network, station=args.station, lat=args.lat, lon=args.lon,
            elev_m=args.elev, model=args.model, start_date=args.start_date,
            location=args.location, channels=args.channels, sample_rate=args.sample_rate,
            fdsnws_url=args.fdsnws_url,
        )  # fmt: skip
        for w in warnings:
            print(f"  warning: {w}")
        print("New entry:")
        print(json.dumps(entry, indent=2))
        if not args.skip_fdsn_check:
            print(f"Checking {entry['network']}.{entry['station']} on its FDSN server ...")
            print(f"  found channels: {', '.join(check_fdsn(entry))}")
    except StationAdminError as exc:
        raise SystemExit(f"Rejected: {exc}") from None

    _write(stations + [entry], args.dry_run)
    if not args.skip_grids:
        _build_grids(args.dry_run)

    print(
        "\nDone. What happens now:\n"
        f"  - ingest picks {entry['network']}.{entry['station']} up from its next run "
        f"(data from {entry['start_date']} onward)\n"
        "  - the dashboard shows it on the next page load (no restart)\n"
        "  - to archive its history before today, stop the pipeline in the dashboard and run:\n"
        f"      python run_pipeline.py --gap-fill --archive-only --start {entry['start_date']}\n"
        "    (~4 min per station-day; then press Start again)\n"
        "  - RUNBOOK.md has the checks to do after the first day runs."
    )


def cmd_retire(args: argparse.Namespace) -> None:
    stations = load_stations(STATIONS_FILE)
    try:
        entry = set_end_date(stations, args.station, args.end_date, args.network)
    except StationAdminError as exc:
        raise SystemExit(f"Rejected: {exc}") from None
    print(f"{entry['network']}.{entry['station']}: end_date = {args.end_date}")
    _write(stations, args.dry_run)
    print(
        "\nDone. Ingest stops requesting it, the dark-station alert ignores it, the\n"
        "dashboard shows it as Retired, and its history is still used when an old\n"
        "day is re-run. If it is in 5-catalog/config.yaml triage.core_stations, the\n"
        "catalog step will warn: remove it from that list."
    )


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    a = sub.add_parser("add", help="add a station")
    a.add_argument("--network", default="AM")
    a.add_argument("--station", required=True, help="e.g. R1234")
    a.add_argument("--lat", type=float, required=True)
    a.add_argument("--lon", type=float, required=True)
    a.add_argument("--elev", type=float, required=True, help="elevation in metres")
    a.add_argument("--model", required=True, help="RS3D, RS4D, RS1D or broadband")
    a.add_argument("--start-date", required=True, help="first day with data, YYYY-MM-DD")
    a.add_argument("--location", default="00")
    a.add_argument("--channels", default=None, help="override the channel pattern (default from model)")
    a.add_argument("--sample-rate", type=float, default=100.0)
    a.add_argument("--fdsnws-url", default=None, help="only for non-AM networks")
    a.add_argument("--skip-fdsn-check", action="store_true")
    a.add_argument("--skip-grids", action="store_true")
    a.add_argument("--dry-run", action="store_true")
    a.set_defaults(func=cmd_add)

    r = sub.add_parser("retire", help="set a station's end_date")
    r.add_argument("--station", required=True)
    r.add_argument("--network", default=None)
    r.add_argument("--end-date", required=True, help="last day with data, YYYY-MM-DD")
    r.add_argument("--dry-run", action="store_true")
    r.set_defaults(func=cmd_retire)

    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
