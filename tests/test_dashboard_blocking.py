"""Handlers that read MiniSEED or walk the raw archive must not block the event loop.

FastAPI runs a plain ``def`` handler in its threadpool and an ``async def`` one
on the event loop; blocking file I/O in the latter stalls every other request
(the status poll, the WebSocket) until it returns.
"""

from __future__ import annotations

import inspect

import pytest

import dashboard.routes.pipeline as pipeline
import dashboard.routes.stations as stations
import dashboard.routes.system as system
import dashboard.routes.waveforms as waveforms

BLOCKING = [
    stations.station_detail,
    waveforms.waveform,
    waveforms.waveforms_all,
    waveforms.event_waveforms,
    waveforms.event_waveforms_all,
    waveforms.helicorder,
    pipeline.station_health,
    pipeline.data_completeness,
    pipeline.pick_quality,
    pipeline.station_picks,
    system.disk,
]


@pytest.mark.parametrize("handler", BLOCKING, ids=lambda h: h.__name__)
def test_runs_in_the_threadpool(handler):
    assert not inspect.iscoroutinefunction(handler)
