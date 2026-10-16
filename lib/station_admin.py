"""Add or retire a station in stations.json: the checks and the write.

Shared by ``scripts/add_station.py`` and the dashboard's station routes, so
both apply exactly the same rules. Nothing here prints or exits; problems are
raised as ``StationAdminError`` subclasses carrying a message for a person.

The NLLoc grid rebuild a new station needs is left to the caller
(``GRID_COMMAND``): it takes minutes.
"""

from __future__ import annotations

import copy
import fnmatch
import json
import sys
from datetime import date
from pathlib import Path

from lib.atomic_io import atomic_write_text
from lib.geometry import study_area
from lib.models import StationValidationError, validate_stations

ROOT = Path(__file__).resolve().parent.parent
STATIONS_FILE = ROOT / "stations.json"
GRID_COMMAND = [sys.executable, str(ROOT / "scripts" / "nlloc_build_grids.py")]

# channels pattern per Raspberry Shake model (lib.models.channel_layout agrees)
MODEL_CHANNELS = {"RS3D": "EH?", "RS4D": "E??", "RS1D": "EHZ", "BROADBAND": "HH?"}


class StationAdminError(ValueError):
    """A station change was refused; str() says why."""


class StationExists(StationAdminError):
    pass


class StationNotFound(StationAdminError):
    pass


class StationRejected(StationAdminError):
    """The change would leave stations.json invalid, or the server disagrees."""


def load_stations(path: Path = STATIONS_FILE) -> list[dict]:
    return list(json.loads(Path(path).read_text()))


def write_stations(stations: list[dict], path: Path = STATIONS_FILE) -> None:
    atomic_write_text(json.dumps(stations, indent=2) + "\n", Path(path))


def _validate(stations: list[dict]) -> list[str]:
    """The checks every stage runs at load time; returns warnings."""
    try:
        return list(validate_stations(stations))
    except StationValidationError as exc:
        box = study_area()
        raise StationRejected(
            f"{exc} (study area: lat {box['lat_min']:.2f}..{box['lat_max']:.2f}, "
            f"lon {box['lon_min']:.2f}..{box['lon_max']:.2f})"
        ) from None


def build_entry(
    stations: list[dict],
    *,
    network: str,
    station: str,
    lat: float,
    lon: float,
    elev_m: float,
    model: str,
    start_date: str,
    location: str = "00",
    channels: str | None = None,
    sample_rate: float = 100.0,
    fdsnws_url: str | None = None,
) -> tuple[dict, list[str]]:
    """The new stations.json entry and any validation warnings.

    The instrument block is copied from an existing station of the same model.
    The whole list is validated with the entry in place.
    """
    if any(s["station"] == station and s["network"] == network for s in stations):
        raise StationExists(f"{network}.{station} is already in stations.json")
    model_key = model.upper()
    template = next((s for s in stations if str(s.get("model", "")).upper() == model_key), None)
    if template is None:
        raise StationRejected(
            f"No existing {model} station to copy the instrument block from; "
            "add one by hand to stations.json (see an RS3D entry for the shape)."
        )
    entry: dict = {
        "network": network,
        "station": station,
        "location": location,
        "channels": channels or MODEL_CHANNELS.get(model_key, "EH?"),
        "latitude": lat,
        "longitude": lon,
        "elevation_m": elev_m,
        "sample_rate_hz": sample_rate,
        "start_date": start_date,
        "model": model,
        "instrument": copy.deepcopy(template["instrument"]),
    }
    if fdsnws_url:
        entry["fdsnws_url"] = fdsnws_url
    return entry, _validate(stations + [entry])


def check_fdsn(entry: dict, timeout: float = 60.0) -> list[str]:
    """One metadata request: the station's channel codes on its FDSN server.

    Raises StationRejected if the server has none matching ``entry["channels"]``.
    """
    from obspy.clients.fdsn import Client

    url = entry.get("fdsnws_url") or (
        "https://data.raspberryshake.org" if entry["network"] == "AM" else "IRIS"
    )
    try:
        inv = Client(url, timeout=timeout).get_stations(
            network=entry["network"], station=entry["station"], level="channel"
        )
    except Exception as exc:  # noqa: BLE001 - obspy raises several unrelated types
        raise StationRejected(
            f"{url} has no {entry['network']}.{entry['station']}: {exc}"
        ) from None
    chans = sorted({c.code for n in inv for s in n for c in s})
    if not any(fnmatch.fnmatch(c, entry["channels"]) for c in chans):
        raise StationRejected(
            f"{url} lists channels {', '.join(chans) or 'none'}; none match "
            f"{entry['channels']!r} (check the model)"
        )
    return chans


def set_end_date(
    stations: list[dict], station: str, end_date: str, network: str | None = None
) -> dict:
    """Set end_date (inclusive last day) on a station in `stations`; returns its entry."""
    hits = [s for s in stations if s["station"] == station and network in (None, s["network"])]
    if not hits:
        raise StationNotFound(f"{station} is not in stations.json")
    if len(hits) > 1:
        raise StationRejected(f"{station} exists in more than one network; give the network")
    try:
        date.fromisoformat(end_date)
    except ValueError:
        raise StationRejected(f"end_date {end_date!r} is not YYYY-MM-DD") from None
    hits[0]["end_date"] = end_date
    _validate(stations)
    return hits[0]
