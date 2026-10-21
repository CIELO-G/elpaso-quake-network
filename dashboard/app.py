"""FastAPI app construction: middleware + router registration.

Each domain (system, pipeline, stations, catalog, waveforms, review, export)
lives in its own router module under ``dashboard/routes/``. This file just
wires them up. Keep it small — anything more than middleware config or
router includes belongs in a router module or a shared helper.
"""

from __future__ import annotations

import os

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from dashboard.deps import STATIC_DIR
from dashboard.middleware import BasicAuthMiddleware, RateLimitMiddleware
from dashboard.routes import (
    admin as admin_routes,
)
from dashboard.routes import (
    catalog as catalog_routes,
)
from dashboard.routes import (
    export as export_routes,
)
from dashboard.routes import (
    noise as noise_routes,
)
from dashboard.routes import (
    pipeline as pipeline_routes,
)
from dashboard.routes import (
    review as review_routes,
)
from dashboard.routes import (
    station_admin as station_admin_routes,
)
from dashboard.routes import (
    stations as stations_routes,
)
from dashboard.routes import (
    system as system_routes,
)
from dashboard.routes import (
    waveforms as waveforms_routes,
)

app = FastAPI(title="El Paso Seismic Monitor")


# ── Background tasks ─────────────────────────────────────────────
@app.on_event("startup")
async def _start_background_tasks() -> None:
    """Spawn the WebSocket status broadcaster.

    Without this, /api/status was the only thing that fanned out to WS
    clients — but the frontend skips HTTP polling when a WS is up, so
    all-WS-connected = status frozen forever. The broadcaster watches
    pipeline_status.json's mtime and pushes on change.
    """
    import asyncio

    asyncio.create_task(system_routes.status_broadcast_loop())


# ── CORS ─────────────────────────────────────────────────────────
_CORS_ORIGINS = os.environ.get("CORS_ORIGINS", "http://localhost:8000,http://127.0.0.1:8000").split(
    ","
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=_CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── Auth + rate limiting ─────────────────────────────────────────
app.add_middleware(BasicAuthMiddleware)
app.add_middleware(RateLimitMiddleware)

# ── Static assets ────────────────────────────────────────────────
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

# ── Routers ──────────────────────────────────────────────────────
app.include_router(system_routes.router)
app.include_router(stations_routes.router)
app.include_router(station_admin_routes.router)
app.include_router(noise_routes.router)
app.include_router(pipeline_routes.router)
app.include_router(catalog_routes.router)
app.include_router(waveforms_routes.router)
app.include_router(review_routes.router)
app.include_router(export_routes.router)
app.include_router(admin_routes.router)
