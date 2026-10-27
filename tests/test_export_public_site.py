"""scripts/export_public_site.py: retired event pages and the old-id map."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location(
    "export_public_site", ROOT / "scripts/export_public_site.py"
)
site = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(site)


def test_old_pages_go_and_old_ids_of_exported_events_map_to_new(tmp_path):
    events = tmp_path / "events"
    events.mkdir()
    for eid in ("ep20251122-0001", "ep20251122T183812", "ep20260101T000000"):
        (events / f"{eid}.json").write_text("{}")
    site.retire_old_pages(
        tmp_path,
        {"ep20251122T183812"},
        {"ep20251122-0001": "ep20251122T183812", "ep20251201-0000": "ep20251201T101010"},
    )
    assert sorted(p.stem for p in events.iterdir()) == ["ep20251122T183812"]
    aliases = json.loads((tmp_path / "aliases.json").read_text())
    assert aliases == {"ep20251122-0001": "ep20251122T183812"}  # unpublished old id not exposed


def _git(repo, *args):
    import subprocess
    subprocess.run(["git", "-C", str(repo), *args], check=True,
                   capture_output=True)


def _site_repo(tmp_path):
    (tmp_path / "data" / "events").mkdir(parents=True)
    (tmp_path / "data" / "catalog.json").write_text("[]")
    (tmp_path / "data" / "meta.json").write_text('{"generated_utc": "2026-10-01T00:00:00+00:00"}')
    _git(tmp_path, "init", "-q")
    _git(tmp_path, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A")
    _git(tmp_path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
    return tmp_path


def test_a_new_meta_stamp_alone_is_not_a_data_change(tmp_path):
    repo = _site_repo(tmp_path)
    (repo / "data" / "meta.json").write_text('{"generated_utc": "2026-10-27T03:00:00+00:00"}')
    (repo / "assets.js").write_text("// site code is not data")
    assert not site.data_changed(repo)


def test_a_changed_or_new_event_file_is_a_data_change(tmp_path):
    repo = _site_repo(tmp_path)
    (repo / "data" / "events" / "ep20261027T000000.json").write_text("{}")
    assert site.data_changed(repo)
    (repo / "data" / "events" / "ep20261027T000000.json").unlink()
    (repo / "data" / "catalog.json").write_text('[{"event_id": "x"}]')
    assert site.data_changed(repo)


def test_without_git_every_export_counts_as_a_change(tmp_path):
    assert site.data_changed(tmp_path)


def test_previous_stamp(tmp_path):
    meta = tmp_path / "meta.json"
    assert site.previous_stamp(meta) is None
    meta.write_text('{"generated_utc": "2026-10-01T00:00:00+00:00"}')
    assert site.previous_stamp(meta) == "2026-10-01T00:00:00+00:00"
    meta.write_text("not json")
    assert site.previous_stamp(meta) is None
