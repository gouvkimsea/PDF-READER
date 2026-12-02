"""Platform API key authentication and sliding-window rate limiting middleware."""

from __future__ import annotations

import hmac
import math
import os
import threading
import time
from collections import OrderedDict, deque
from typing import Iterable, Optional

from fastapi import status
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

PUBLIC_EXEMPT_PATHS = frozenset(
    {
        "/api/health",
        "/docs",
        "/redoc",
        "/openapi.json",
    }
)


def parse_api_keys(raw_keys: Optional[Iterable[str] | str]) -> dict[str, str]:
    """
    Parse API key definitions into `{secret: client_label}` mapping.

    Supports either `"secret"` or `"client-label:secret"` items (list or comma-separated string).
    """
    if raw_keys is None:
        env_raw = os.environ.get("PIPER_API_KEYS", "").strip()
        if not env_raw:
            return {}
        tokens = [part.strip() for part in env_raw.split(",") if part.strip()]
    elif isinstance(raw_keys, str):
        tokens = [part.strip() for part in raw_keys.split(",") if part.strip()]
    else:
        tokens = [str(part).strip() for part in raw_keys if str(part).strip()]

    mapping: dict[str, str] = {}
    for idx, entry in enumerate(tokens):
        if ":" in entry:
            label, secret = entry.split(":", 1)
            clean_secret = secret.strip()
            clean_label = label.strip() or f"client-{idx + 1}"
        else:
            clean_secret = entry
            clean_label = f"client-{idx + 1}"
        if clean_secret:
            mapping[clean_secret] = clean_label
    return mapping


def _extract_bearer_or_api_key(scope: Scope) -> str:
    for raw_name, raw_val in scope.get("headers", []):
        name = raw_name.decode("latin1").lower()
        val = raw_val.decode("latin1").strip()
        if name == "x-api-key" and val:
            return val
        if name == "authorization" and val.lower().startswith("bearer "):
            token = val[7:].strip()
            if token:
                return token
    return ""


def _resolve_client_key_label(token: str, key_map: dict[str, str]) -> Optional[str]:
    if not token or not key_map:
        return None
    matched_label: Optional[str] = None
    for secret, label in key_map.items():
        if hmac.compare_digest(token.encode("utf-8"), secret.encode("utf-8")):
            matched_label = label
    return matched_label


def _is_exempt_path(path: str) -> bool:
    if path in PUBLIC_EXEMPT_PATHS:
        return True
    if path.startswith("/docs/") or path.startswith("/redoc/"):
        return True
    return False


class ApiKeyAuthMiddleware:
    """ASGI middleware enforcing API Key or Bearer authentication when keys are configured."""

    def __init__(self, app: ASGIApp, api_keys: dict[str, str]) -> None:
        self.app = app
        self.api_keys = dict(api_keys)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not self.api_keys:
            await self.app(scope, receive, send)
            return

        method = str(scope.get("method", "GET")).upper()
        path = str(scope.get("path", ""))
        if method == "OPTIONS" or _is_exempt_path(path) or not path.startswith("/api/"):
            await self.app(scope, receive, send)
            return

        token = _extract_bearer_or_api_key(scope)
        client_label = _resolve_client_key_label(token, self.api_keys)
        if client_label is None:
            response = JSONResponse(
                status_code=status.HTTP_401_UNAUTHORIZED,
                headers={"WWW-Authenticate": "Bearer"},
                content={
                    "error": "unauthorized",
                    "detail": "Missing or invalid API key. Provide 'X-API-Key' or 'Authorization: Bearer <key>'.",
                },
            )
            await response(scope, receive, send)
            return

        state = scope.setdefault("state", {})
        if isinstance(state, dict):
            state["api_client_id"] = client_label
        await self.app(scope, receive, send)


class SlidingWindowRateLimiter:
    """Thread-safe per-client sliding-window request rate limiter with bounded bucket memory."""

    def __init__(
        self,
        max_requests: int = 120,
        window_seconds: int = 60,
        max_buckets: int = 2048,
    ) -> None:
        self.max_requests = max(1, int(max_requests))
        self.window_seconds = max(1, int(window_seconds))
        self.max_buckets = max(1, int(max_buckets))
        self._lock = threading.Lock()
        self._buckets: OrderedDict[str, deque[float]] = OrderedDict()

    def check_and_record(self, bucket_key: str) -> tuple[bool, int, int, int]:
        """Return `(allowed, limit, remaining, retry_after_sec)`."""
        now = time.monotonic()
        cutoff = now - self.window_seconds
        with self._lock:
            dq = self._buckets.get(bucket_key)
            if dq is None:
                dq = deque()
                self._buckets[bucket_key] = dq
            else:
                self._buckets.move_to_end(bucket_key)
            while dq and dq[0] <= cutoff:
                dq.popleft()

            # Prune expired idle buckets first, then oldest-used buckets if still over capacity.
            if len(self._buckets) > self.max_buckets:
                stale = [
                    k
                    for k, q in self._buckets.items()
                    if k != bucket_key and (not q or q[-1] <= cutoff)
                ]
                for k in stale:
                    del self._buckets[k]
                while len(self._buckets) > self.max_buckets:
                    oldest_key, _ = self._buckets.popitem(last=False)
                    if oldest_key == bucket_key:
                        self._buckets[oldest_key] = dq
                        break

            if len(dq) >= self.max_requests:
                oldest = dq[0]
                retry_after = max(1, int(math.ceil((oldest + self.window_seconds) - now)))
                return False, self.max_requests, 0, retry_after

            dq.append(now)
            remaining = max(0, self.max_requests - len(dq))
            reset_sec = max(1, int(math.ceil((dq[0] + self.window_seconds) - now)))
            return True, self.max_requests, remaining, reset_sec


class RateLimitMiddleware:
    """ASGI middleware applying per-client rate limits to `/api/*` endpoints."""

    def __init__(
        self,
        app: ASGIApp,
        limiter: SlidingWindowRateLimiter,
        exempt_paths: frozenset[str] = PUBLIC_EXEMPT_PATHS,
    ) -> None:
        self.app = app
        self.limiter = limiter
        self.exempt_paths = exempt_paths

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        method = str(scope.get("method", "GET")).upper()
        path = str(scope.get("path", ""))
        if method == "OPTIONS" or not path.startswith("/api/") or path in self.exempt_paths:
            await self.app(scope, receive, send)
            return

        state = scope.get("state")
        client_id = None
        if isinstance(state, dict):
            client_id = state.get("api_client_id")
        if not client_id:
            client_addr = scope.get("client")
            client_id = str(client_addr[0]) if client_addr else "local"

        allowed, limit, remaining, reset_or_retry = self.limiter.check_and_record(str(client_id))
        if not allowed:
            response = JSONResponse(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                headers={
                    "Retry-After": str(reset_or_retry),
                    "X-RateLimit-Limit": str(limit),
                    "X-RateLimit-Remaining": "0",
                    "X-RateLimit-Reset": str(reset_or_retry),
                },
                content={
                    "error": "rate_limit_exceeded",
                    "detail": (
                        f"Rate limit of {limit} requests per {self.limiter.window_seconds}s "
                        f"exceeded. Retry in {reset_or_retry}s."
                    ),
                },
            )
            await response(scope, receive, send)
            return

        async def send_with_rate_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                headers.extend(
                    [
                        (b"x-ratelimit-limit", str(limit).encode("latin1")),
                        (b"x-ratelimit-remaining", str(remaining).encode("latin1")),
                        (b"x-ratelimit-reset", str(reset_or_retry).encode("latin1")),
                    ]
                )
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_rate_headers)
