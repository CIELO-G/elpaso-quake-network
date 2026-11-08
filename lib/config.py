"""Shared configuration helpers for the El Paso seismic pipeline."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import yaml

from lib.models import validate_stations


def yaml_keys(path: str | Path) -> set[str]:
    """Top-level keys actually present in a YAML file (no defaults applied)."""
    with open(path) as f:
        data = yaml.safe_load(f) or {}
    return set(data) if isinstance(data, dict) else set()


def load_config(path: str | Path, defaults: dict[str, Any] | None = None) -> dict[str, Any]:
    """Load YAML configuration and apply defaults.

    Parameters
    ----------
    path : str or Path
        Path to the YAML config file.
    defaults : dict, optional
        Default values applied for missing keys.

    Returns
    -------
    dict
        Merged configuration dictionary.

    Raises
    ------
    FileNotFoundError
        If the config file does not exist.
    yaml.YAMLError
        If the file is not valid YAML.
    """
    path = Path(path)
    if not path.exists():
        raise FileNotFoundError(f"Configuration file not found: {path}")

    with open(path) as f:
        config = yaml.safe_load(f)

    if config is None:
        config = {}

    if defaults:
        for key, val in defaults.items():
            config.setdefault(key, val)

    return config


# Surveyed station positions that must not be published. stations.json (in
# the public repo) keeps the positions the operators publish, which for
# Raspberry Shakes are rounded to ~1 km for the hosts' privacy; this file,
# next to it and gitignored, maps "NET.STA" to the exact values. Only
# position keys can be overridden.
LOCAL_OVERRIDES_NAME = "stations.local.json"
_OVERRIDE_KEYS = ("latitude", "longitude", "elevation_m")


def apply_local_overrides(stations: list[dict[str, Any]], path: str | Path) -> list[dict[str, Any]]:
    """Return ``stations`` with exact positions from stations.local.json applied.

    ``path`` is the stations.json the list came from; the override file is
    looked for beside it. Entries are copied, never edited in place, so a
    caller that writes stations.json back cannot leak the exact positions.
    """
    local = Path(path).with_name(LOCAL_OVERRIDES_NAME)
    if not local.exists():
        return stations
    overrides = json.loads(local.read_text())
    known = {f"{s['network']}.{s['station']}" for s in stations}
    for code in sorted(set(overrides) - known):
        print(f"  WARNING: {LOCAL_OVERRIDES_NAME}: {code} is not in {Path(path).name}", file=sys.stderr)
    out = []
    for s in stations:
        o = overrides.get(f"{s['network']}.{s['station']}")
        if o:
            s = {**s, **{k: o[k] for k in _OVERRIDE_KEYS if k in o}}
        out.append(s)
    return out


def load_stations(path: str | Path) -> list[dict[str, Any]]:
    """Load and validate the station list from a JSON file.

    Exact positions from stations.local.json, if present beside it, are
    applied (see apply_local_overrides).

    Parameters
    ----------
    path : str or Path
        Path to stations.json.

    Returns
    -------
    list[dict]
        Validated list of station entries.

    Raises
    ------
    FileNotFoundError
        If the stations file does not exist.
    ValueError
        If the file content is invalid.
    """
    path = Path(path)
    if not path.exists():
        raise FileNotFoundError(f"Stations file not found: {path}")

    with open(path) as f:
        stations = apply_local_overrides(json.load(f), path)

    # Run validation (raises StationValidationError for critical issues)
    warnings = validate_stations(stations)
    for w in warnings:
        print(f"  WARNING: {w}", file=sys.stderr)

    return stations


def validate_config_cli(config_path: str, stations_path: str | None = None) -> bool:
    """Validate a configuration file and optionally a stations file.

    Returns True if all validations pass, False otherwise.
    Prints issues to stderr.
    """
    ok = True

    try:
        config = load_config(config_path)
        print(f"Config OK: {config_path} ({len(config)} keys)")
    except (FileNotFoundError, yaml.YAMLError) as e:
        print(f"Config FAIL: {config_path}: {e}", file=sys.stderr)
        ok = False

    if stations_path:
        try:
            stations = load_stations(stations_path)
            print(f"Stations OK: {stations_path} ({len(stations)} stations)")
        except (FileNotFoundError, ValueError) as e:
            print(f"Stations FAIL: {stations_path}: {e}", file=sys.stderr)
            ok = False

    return ok
