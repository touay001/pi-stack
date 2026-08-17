#!/usr/bin/env python3
"""HTTP wrapper for llama-swap REST endpoints."""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any


# ── Data types ────────────────────────────────────────────────────────

@dataclass(frozen=True)
class ModelState:
    """Single model entry from /v1/models."""
    id: str
    status: str  # "loaded" | "unloaded"


@dataclass
class ModelsResponse:
    """Parsed response from GET /v1/models."""
    models: list[ModelState]


@dataclass
class ApiError(Exception):
    """Raised when an endpoint returns non-OK."""
    message: str
    http_code: int | None = None

    def __str__(self) -> str:
        suffix = f" [{self.http_code}]" if self.http_code is not None else ""
        return f"llama-swap{suffix}: {self.message}"


# ── Client ────────────────────────────────────────────────────────────

class LlamaSwapClient:
    """Thin urllib-based client for llama-swap (:8080).

    Accepts either a full URL string or (host, port) pair.
    Default: http://127.0.0.1:8080
    """

    DEFAULT_HOST = "127.0.0.1"
    DEFAULT_PORT = 8080

    def __init__(
        self,
        server: str | None = None,
        port: int | None = None,
        *,
        timeout: float = 3.0,
    ) -> None:
        # Allow caller to supply either a full URL string (positional)
        # or separate (server, port) tuple-style arguments.
        if isinstance(server, str):
            if "://" not in server:
                # Bare endpoint like '127.0.0.1:8080' — prepend scheme so
                # urllib.parse.urlparse doesn't misread the host as a scheme.
                server = f"http://{server}"
            url = server.rstrip("/")
        else:
            url = f"http://{self.DEFAULT_HOST}:{self.DEFAULT_PORT}"

        # Ensure every constructed URL has an explicit port so we never
        # accidentally hit HTTP-default :80 on remote hosts.
        parsed = urllib.parse.urlparse(url)
        if parsed.port is None:
            url = (
                f"{parsed.scheme}://{parsed.hostname}:{self.DEFAULT_PORT}{parsed.path}"
            ).rstrip("/")

        self.base = url
        self.timeout = timeout

    # -- helpers ---------------------------------------------------------

    @staticmethod
    def _get(url: str, timeout: float) -> tuple[int, bytes]:
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read()

    @staticmethod
    def _patch(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, bytes]:
        body = json.dumps(payload).encode()
        req = urllib.request.Request(
            url, data=body, method="PATCH",
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read()

    @staticmethod
    def _check(status: int, body: bytes, label: str) -> bytes:
        if status < 200 or status >= 300:
            text = body.decode(errors="replace").strip()[:120]
            raise ApiError(f"{label} failed ({status}): {text}", status)
        return body

    # -- public API ------------------------------------------------------

    def get_models(self) -> ModelsResponse:
        """GET /v1/models → parsed list of ModelState objects."""
        raw = self._get(f"{self.base}/v1/models", self.timeout)[1]
        data = json.loads(raw)["data"]
        return ModelsResponse(models=[
            ModelState(id=m["id"], status=m["status"]["value"]) for m in data
        ])

    def unload(self) -> bool:
        """GET /unload — free all resident VRAM. Returns True on success."""
        _, body = self._get(f"{self.base}/unload", self.timeout)
        self._check(body=b"", label="/unload")[0]  # validate connection alive
        return b"OK" in body

    def swap(self, target_id: str) -> bool:
        """PATCH /upstream/<model-id> — load *target*, implicit-unload others."""
        _, body = self._patch(
            f"{self.base}/upstream/{urllib.parse.quote(target_id)}", {}, self.timeout,
        )
        self._check(body=b"", label=f"/upstream/{target_id}")
        return True

    def health_check(self) -> bool:
        """Quick probe — does anything respond?"""
        try:
            self.get_models()
            return True
        except (urllib.error.URLError, OSError, ApiError):
            return False


if __name__ == "__main__":
    c = LlamaSwapClient()
    print("Models:", [(m.id, m.status) for m in c.get_models().models])
