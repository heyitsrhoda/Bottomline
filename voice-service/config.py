"""Settings for the voice service, read from the environment (Coder secrets).

Secret names are matched case-insensitively and a few aliases are accepted, so
`PLIVO_AUTH_ID`, `plivo_auth_id` and `PLIVO_AUTHID` all work. Values are never printed.
"""

from __future__ import annotations

import os
import re
import secrets
from dataclasses import dataclass, field
from pathlib import Path

from audio import MULAW_8K, SUPPORTED

TOKEN_FILE = Path.home() / ".voice-service-token"
DATA_DIR = Path(__file__).parent / "data"


def env_ci(*names: str) -> str:
    """First non-empty env var among `names`, matched exactly and then case-insensitively."""
    for n in names:
        v = os.environ.get(n, "").strip()
        if v:
            return v
    lower = {k.lower(): v for k, v in os.environ.items()}
    for n in names:
        v = lower.get(n.lower(), "").strip()
        if v:
            return v
    return ""


def to_e164(raw: str, default_country: str = "1") -> str:
    """'+1 (415) 555-1234' / '4155551234' / '14155551234' -> '+14155551234'. Raises ValueError."""
    s = raw.strip()
    digits = re.sub(r"\D", "", s)
    if s.startswith("+"):
        pass
    elif len(digits) == 10:
        digits = default_country + digits
    elif len(digits) == 11 and digits.startswith(default_country):
        pass
    elif s.startswith("00"):
        digits = digits[2:]
    else:
        raise ValueError(f"cannot read {raw!r} as a phone number; use E.164 like +14155551234")
    if not 8 <= len(digits) <= 15:
        raise ValueError(f"{raw!r} is not a valid phone number")
    return "+" + digits


def load_service_token() -> str:
    """Bearer token that protects /calls. From VOICE_SERVICE_TOKEN, else ~/.voice-service-token (created on first use)."""
    t = env_ci("VOICE_SERVICE_TOKEN")
    if t:
        return t
    if TOKEN_FILE.exists():
        t = TOKEN_FILE.read_text().strip()
        if t:
            return t
    t = secrets.token_urlsafe(32)
    TOKEN_FILE.write_text(t)
    TOKEN_FILE.chmod(0o600)
    return t


@dataclass
class Settings:
    plivo_auth_id: str = ""
    plivo_auth_token: str = ""
    plivo_number: str = ""
    allowed_to: list[str] = field(default_factory=list)  # only these numbers may be called
    default_to: str = ""
    public_url: str = ""
    port: int = 8000
    max_call_minutes: float = 5.0
    service_token: str = ""
    content_type: str = MULAW_8K
    l16_big_endian: bool = False
    validate_signature: bool = True
    gemini_voice: str | None = None
    gemini_thinking: str | None = None
    ring_timeout_s: int = 45
    human_gate: str = "none"  # "keypress": agent starts only after the callee presses 1; "none": agent listens and classifies

    @property
    def ws_url(self) -> str:
        return re.sub(r"^http", "ws", self.public_url)  # https -> wss, http -> ws

    def missing(self) -> list[str]:
        out = []
        if not self.plivo_auth_id:
            out.append("PLIVO_AUTH_ID")
        if not self.plivo_auth_token:
            out.append("PLIVO_AUTH_TOKEN")
        if not self.plivo_number:
            out.append("PLIVO_PHONE_NUMBER")
        if not self.allowed_to:
            out.append("DEMO_TO_NUMBER")
        if not self.public_url:
            out.append("PUBLIC_URL")
        return out


def load_settings() -> Settings:
    port = int(env_ci("PORT") or 8000)
    public = env_ci("PUBLIC_URL")
    if not public:
        proxy = os.environ.get("VSCODE_PROXY_URI", "")
        if proxy:
            public = proxy.replace("{{port}}", str(port))
    public = public.rstrip("/")

    def num(*names: str) -> str:
        raw = env_ci(*names)
        return to_e164(raw) if raw else ""

    demo = num("DEMO_TO_NUMBER", "DEMO_PHONE", "MY_PHONE_NUMBER")
    allowed = [to_e164(n) for n in re.split(r"[,\s]+", env_ci("ALLOWED_TO_NUMBERS")) if n] or ([demo] if demo else [])
    if (env_ci("HUMAN_GATE") or "none").lower() not in ("keypress", "none"):
        raise ValueError("HUMAN_GATE must be keypress or none")
    ctype = env_ci("PLIVO_CONTENT_TYPE") or MULAW_8K
    if ctype not in SUPPORTED:
        raise ValueError(f"PLIVO_CONTENT_TYPE must be one of {SUPPORTED}")
    return Settings(
        plivo_auth_id=env_ci("PLIVO_AUTH_ID", "PLIVO_AUTHID", "PLIVO_ID"),
        plivo_auth_token=env_ci("PLIVO_AUTH_TOKEN", "PLIVO_AUTHTOKEN", "PLIVO_TOKEN"),
        plivo_number=num("PLIVO_PHONE_NUMBER", "PLIVO_NUMBER", "PLIVO_FROM_NUMBER", "PLIVO_FROM"),
        allowed_to=allowed,
        default_to=demo,
        public_url=public,
        port=port,
        max_call_minutes=float(env_ci("MAX_CALL_MINUTES") or 5),
        service_token=load_service_token(),
        content_type=ctype,
        l16_big_endian=env_ci("PLIVO_L16_BIG_ENDIAN").lower() in ("1", "true", "yes"),
        validate_signature=env_ci("PLIVO_VALIDATE_SIGNATURE").lower() not in ("0", "false", "no"),
        gemini_voice=env_ci("GEMINI_VOICE") or None,
        gemini_thinking=env_ci("GEMINI_THINKING_LEVEL") or None,
        human_gate=(env_ci("HUMAN_GATE") or "none").lower(),
    )
