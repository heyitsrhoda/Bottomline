"""Thin async wrapper over the Plivo REST SDK (which is blocking), so the app can swap in a fake in tests."""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Protocol

log = logging.getLogger("voice.plivo")


class PlivoApiProtocol(Protocol):
    async def create_call(self, *, to: str, answer_url: str, hangup_url: str, machine_url: str, time_limit: int, ring_timeout: int) -> str: ...
    async def hangup(self, call_uuid: str) -> None: ...
    async def cancel(self, request_uuid: str) -> None: ...


class PlivoApi:
    def __init__(self, auth_id: str, auth_token: str, from_number: str) -> None:
        import plivo

        self._client = plivo.RestClient(auth_id, auth_token)
        self._from = from_number

    async def create_call(self, *, to: str, answer_url: str, hangup_url: str, machine_url: str, time_limit: int, ring_timeout: int) -> str:
        """Places the call; returns Plivo's request UUID."""
        resp = await asyncio.to_thread(
            self._client.calls.create,
            from_=self._from,
            to_=to,
            answer_url=answer_url,
            answer_method="POST",
            hangup_url=hangup_url,
            hangup_method="POST",
            # Plivo's machine detection is deliberately NOT requested: it flags call-screening
            # assistants (and some people) as machines, and the agent decides from what it hears.
            time_limit=time_limit,
            ring_timeout=ring_timeout,
        )
        return _first(getattr(resp, "request_uuid", None) or (resp.get("request_uuid") if isinstance(resp, dict) else None))

    async def hangup(self, call_uuid: str) -> None:
        await asyncio.to_thread(self._client.calls.hangup, call_uuid)

    async def cancel(self, request_uuid: str) -> None:
        await asyncio.to_thread(self._client.calls.cancel, request_uuid)


def _first(v: Any) -> str:
    if isinstance(v, (list, tuple)):
        v = v[0] if v else ""
    return str(v or "")
