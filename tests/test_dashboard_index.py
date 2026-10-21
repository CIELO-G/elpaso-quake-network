"""The dashboard page itself must be revalidated, never cached heuristically."""

from __future__ import annotations

from fastapi import FastAPI
from starlette.testclient import TestClient

import dashboard.routes.system as system


def test_index_is_served_with_no_cache():
    app = FastAPI()
    app.include_router(system.router)
    r = TestClient(app).get("/")
    assert r.status_code == 200 and "text/html" in r.headers["content-type"]
    assert r.headers["cache-control"] == "no-cache"
    assert r.headers.get("etag")  # revalidation stays cheap
