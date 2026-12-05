"""Call records: in memory, mirrored to data/calls.json so results survive a restart."""

from __future__ import annotations

import json
import secrets
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from gemini_call import CallResult

ACTIVE = ("queued", "dialing", "in_progress")
TERMINAL = ("completed", "no_answer", "busy", "failed", "canceled")


@dataclass
class CallRecord:
    call_id: str
    to: str
    brief: dict[str, Any]
    max_minutes: float
    status: str = "queued"
    created_at: float = field(default_factory=time.time)
    stream_token: str = field(default_factory=lambda: secrets.token_urlsafe(24))
    stream_token_used: bool = False
    plivo_request_uuid: str = ""
    plivo_call_uuid: str = ""
    machine_detected: bool | None = None
    gate_prompted: bool = False          # we played the "press 1" prompt
    human_confirmed: bool | None = None  # True once the callee pressed 1
    result: dict[str, Any] | None = None
    hangup: dict[str, Any] | None = None
    stream_events: list[dict[str, Any]] = field(default_factory=list)
    error: str | None = None

    def public(self) -> dict[str, Any]:
        d = asdict(self)
        d.pop("stream_token")
        d.pop("stream_token_used")
        return d


def result_to_dict(r: CallResult) -> dict[str, Any]:
    return asdict(r)


class CallStore:
    def __init__(self, path: Path | None = None) -> None:
        self._path = path
        self._calls: dict[str, CallRecord] = {}
        if path and path.exists():
            try:
                for raw in json.loads(path.read_text()):
                    rec = CallRecord(**raw)
                    if rec.status in ACTIVE:  # the process that owned this call is gone
                        rec.status, rec.error = "failed", "service restarted during the call"
                    self._calls[rec.call_id] = rec
            except Exception:
                pass  # a corrupt file must not stop the service

    def create(self, to: str, brief: dict[str, Any], max_minutes: float) -> CallRecord:
        rec = CallRecord(call_id=uuid.uuid4().hex[:12], to=to, brief=brief, max_minutes=max_minutes)
        self._calls[rec.call_id] = rec
        self.save()
        return rec

    def get(self, call_id: str) -> CallRecord | None:
        return self._calls.get(call_id)

    def active(self) -> CallRecord | None:
        now = time.time()
        for rec in self._calls.values():
            if rec.status in ACTIVE:
                if now - rec.created_at > (rec.max_minutes + 3) * 60:  # stuck: never reached a terminal state
                    rec.status, rec.error = "failed", rec.error or "timed out waiting for the call to finish"
                    continue
                return rec
        return None

    def update(self, rec: CallRecord, **fields: Any) -> None:
        for k, v in fields.items():
            setattr(rec, k, v)
        self.save()

    def save(self) -> None:
        if not self._path:
            return
        self._path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._path.with_suffix(".tmp")
        tmp.write_text(json.dumps([asdict(r) for r in self._calls.values()], indent=1))
        tmp.replace(self._path)
        self._path.chmod(0o600)
