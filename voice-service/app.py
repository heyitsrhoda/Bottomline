"""Voice service: the HTTP/WebSocket surface for the agent (/calls) and for Plivo (/plivo/*).

Run:  python -m uvicorn app:create_default_app --factory --host 0.0.0.0 --port 8000

Agent API (Authorization: Bearer <service token>):
  POST /calls                {"to": "+1...", "brief": {...}}  -> 202 {"call_id", "status"}
  GET  /calls/{id}?wait=60   -> record; with wait, blocks until the call is over (max 60 s)
  POST /calls/{id}/hangup    -> emergency stop
Plivo-facing routes are signed by Plivo (X-Plivo-Signature-V3) and are rejected otherwise.
"""

from __future__ import annotations

import asyncio
import hmac
import logging
import time
from dataclasses import asdict
from typing import Any, Callable
from urllib.parse import parse_qsl
from xml.sax.saxutils import escape

from fastapi import FastAPI, Header, HTTPException, Request, WebSocket
from fastapi.responses import JSONResponse, Response
from plivo.utils import validate_v3_signature

from memory import CogneeMemory
from bridge import BridgeSession
from brief import brief_from_dict
from calls import TERMINAL, CallRecord, CallStore
from config import DATA_DIR, Settings, load_settings, to_e164
from gemini_call import GeminiCall
from plivo_client import PlivoApi, PlivoApiProtocol

log = logging.getLogger("voice.app")

HANGUP_FIELDS = ("CallStatus", "HangupCauseName", "HangupCause", "HangupSource", "Duration", "BillDuration", "StartTime", "AnswerTime", "EndTime", "TotalCost")
STATUS_FROM_PLIVO = {"busy": "busy", "no-answer": "no_answer", "timeout": "no_answer", "cancel": "canceled", "rejected": "failed", "failed": "failed"}
XML = "application/xml"
HANGUP_XML = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>'


def create_app(
    settings: Settings,
    plivo: PlivoApiProtocol | None,
    store: CallStore | None = None,
    gemini_factory: Callable[..., GeminiCall] = GeminiCall,
    memory: CogneeMemory | None = None,
) -> FastAPI:
    app = FastAPI(title="Gemini voice calls", docs_url=None, redoc_url=None, openapi_url=None)
    store = store or CallStore(DATA_DIR / "calls.json")
    sessions: dict[str, BridgeSession] = {}
    app.state.settings, app.state.store, app.state.sessions = settings, store, sessions

    # ---- helpers -----------------------------------------------------------

    def require_agent(authorization: str | None) -> None:
        token = (authorization or "").removeprefix("Bearer ").strip()
        if not token or not hmac.compare_digest(token, settings.service_token):
            raise HTTPException(401, "missing or invalid bearer token")

    def valid_plivo_signature(method: str, uri: str, headers: Any, params: dict[str, str] | None = None) -> bool:
        if not settings.validate_signature:
            return True
        sig, nonce = headers.get("x-plivo-signature-v3"), headers.get("x-plivo-signature-v3-nonce")
        if not sig or not nonce:
            return False
        try:
            return bool(validate_v3_signature(method, uri, nonce, settings.plivo_auth_token, sig, dict(params or {})))
        except Exception:
            log.warning("signature check raised", exc_info=True)
            return False

    async def plivo_form(request: Request) -> dict[str, str]:
        body = (await request.body()).decode("utf-8", "replace")
        return dict(parse_qsl(body, keep_blank_values=True))

    async def verified_form(request: Request) -> dict[str, str]:
        params = await plivo_form(request)
        uri = settings.public_url + request.url.path
        if not valid_plivo_signature("POST", uri, request.headers, params):
            log.warning("rejected unsigned/invalid Plivo request to %s", request.url.path)
            raise HTTPException(403, "invalid signature")
        return params

    def get_record(call_id: str) -> CallRecord:
        rec = store.get(call_id)
        if not rec:
            raise HTTPException(404, "unknown call")
        return rec

    def stream_xml(rec: CallRecord) -> str:
        ws_url = f"{settings.ws_url}/plivo/stream/{rec.call_id}?t={rec.stream_token}"
        status_url = f"{settings.public_url}/plivo/stream-status/{rec.call_id}"
        return (
            '<?xml version="1.0" encoding="UTF-8"?><Response>'
            f'<Stream bidirectional="true" keepCallAlive="true" contentType="{escape(settings.content_type)}" '
            f'statusCallbackUrl="{escape(status_url)}" statusCallbackMethod="POST">{escape(ws_url)}</Stream>'
            "</Response>"
        )

    def mark_not_picked_up(rec: CallRecord, why: str) -> None:
        store.update(
            rec,
            status="no_answer",
            result={
                "outcome": "not_picked_up",
                "summary": f"The call was answered (voicemail, call screening, or nobody pressed 1) but no person confirmed: {why}. The agent never spoke.",
                "commitments": [], "follow_up": ["Try this person again later."], "ended_by": "gate", "end_reason": why,
                "duration_s": 0.0, "line_type": "unknown", "screened": False, "transcript": [], "error": None,
            },
        )

    # ---- public bits ---------------------------------------------------------

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {"ok": True, "missing_config": settings.missing(), "public_url": settings.public_url, "content_type": settings.content_type}

    @app.websocket("/ws-test")
    async def ws_test(ws: WebSocket) -> None:
        """Reachability probe for the public wss:// path (no data, no auth needed)."""
        await ws.accept()
        await ws.send_text("pong")
        await ws.close()

    # ---- agent API -------------------------------------------------------------

    @app.post("/calls", status_code=202)
    async def place_call(request: Request, authorization: str | None = Header(default=None)) -> JSONResponse:
        require_agent(authorization)
        if plivo is None or settings.missing():
            raise HTTPException(503, f"voice service not configured; missing: {', '.join(settings.missing()) or 'plivo client'}")
        try:
            body = await request.json()
            to = to_e164(str(body.get("to") or settings.default_to))
            brief = brief_from_dict(body.get("brief") or {}, max_minutes_cap=settings.max_call_minutes)
        except (ValueError, TypeError, KeyError) as e:
            raise HTTPException(422, str(e))
        if to not in settings.allowed_to:
            raise HTTPException(403, "that number is not on the allowlist")
        if to == settings.plivo_number:
            raise HTTPException(422, "cannot call the service's own number")
        busy = store.active()
        if busy:
            raise HTTPException(409, f"call {busy.call_id} is still {busy.status}")

        rec = store.create(to, asdict(brief), brief.max_minutes)
        store.update(rec, status="dialing")
        base = settings.public_url
        try:
            request_uuid = await plivo.create_call(
                to=to,
                answer_url=f"{base}/plivo/answer/{rec.call_id}",
                hangup_url=f"{base}/plivo/hangup/{rec.call_id}",
                machine_url=f"{base}/plivo/machine/{rec.call_id}",
                time_limit=int(brief.max_minutes * 60) + 30,
                ring_timeout=settings.ring_timeout_s,
            )
        except Exception as e:
            log.exception("Plivo refused the call")
            store.update(rec, status="failed", error=f"Plivo rejected the call: {e}")
            return JSONResponse({"call_id": rec.call_id, "status": "failed", "error": rec.error}, status_code=502)
        store.update(rec, plivo_request_uuid=request_uuid)
        return JSONResponse({"call_id": rec.call_id, "status": rec.status}, status_code=202)

    @app.get("/calls/{call_id}")
    async def read_call(call_id: str, wait: float = 0, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        require_agent(authorization)
        rec = get_record(call_id)
        deadline = time.monotonic() + min(max(wait, 0), 60)
        while rec.status not in TERMINAL and time.monotonic() < deadline:
            await asyncio.sleep(0.5)
        return rec.public()

    @app.post("/calls/{call_id}/hangup")
    async def stop_call(call_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
        require_agent(authorization)
        rec = get_record(call_id)
        if rec.status in TERMINAL or plivo is None:
            return rec.public()
        try:
            if rec.plivo_call_uuid:
                await plivo.hangup(rec.plivo_call_uuid)
            elif rec.plivo_request_uuid:
                await plivo.cancel(rec.plivo_request_uuid)
                store.update(rec, status="canceled")
        except Exception as e:
            raise HTTPException(502, f"Plivo hangup failed: {e}")
        return rec.public()

    # ---- Plivo webhooks --------------------------------------------------------

    @app.post("/plivo/answer/{call_id}")
    async def plivo_answer(call_id: str, request: Request) -> Response:
        await verified_form(request)
        rec = store.get(call_id)
        if not rec or rec.status != "dialing":
            return Response(HANGUP_XML, media_type=XML)
        if settings.human_gate == "keypress":
            # "Answered" only means something picked up (maybe voicemail or a screener). Prove a person is there first.
            brief = brief_from_dict(rec.brief, max_minutes_cap=settings.max_call_minutes)
            hello = f"Hello {brief.callee_name}," if brief.callee_name else "Hello,"
            prompt = f"{hello} this is an automated call from {brief.business_name}. To speak with our AI assistant, press 1 now."
            drop = f"<Speak>{escape(brief.voicemail_message)}</Speak>" if brief.voicemail_message else ""
            store.update(rec, gate_prompted=True)
            xml = (
                '<?xml version="1.0" encoding="UTF-8"?><Response>'
                f'<GetDigits action="{escape(settings.public_url)}/plivo/gate/{rec.call_id}" method="POST" numDigits="1" timeout="10">'
                f"<Speak>{escape(prompt)}</Speak></GetDigits>"
                f"{drop}<Hangup/></Response>"  # reached only if nobody pressed a key: a deterministic voicemail drop
            )
            return Response(xml, media_type=XML)
        return Response(stream_xml(rec), media_type=XML)

    @app.post("/plivo/gate/{call_id}")
    async def plivo_gate(call_id: str, request: Request) -> Response:
        """The ONLY place the audio stream is started in keypress mode."""
        params = await verified_form(request)
        rec = get_record(call_id)
        if rec.status != "dialing" or rec.human_confirmed is not None:
            return Response(HANGUP_XML, media_type=XML)
        digit = params.get("Digits", "").strip()
        if digit == "1":
            store.update(rec, human_confirmed=True)
            return Response(stream_xml(rec), media_type=XML)
        store.update(rec, human_confirmed=False)
        mark_not_picked_up(rec, f"a key other than 1 was pressed ({digit or 'none'})")
        return Response('<?xml version="1.0" encoding="UTF-8"?><Response><Speak>Okay, goodbye.</Speak><Hangup/></Response>', media_type=XML)

    @app.post("/plivo/hangup/{call_id}")
    async def plivo_hangup(call_id: str, request: Request) -> Response:
        params = await verified_form(request)
        rec = get_record(call_id)
        info = {k: params[k] for k in HANGUP_FIELDS if k in params}
        store.update(rec, hangup=info, plivo_call_uuid=rec.plivo_call_uuid or params.get("CallUUID", ""))
        if rec.status == "dialing" and rec.gate_prompted and not rec.human_confirmed:
            store.update(rec, human_confirmed=False)
            mark_not_picked_up(rec, "nobody pressed 1")
        elif rec.status == "dialing":  # the stream never connected
            plivo_status = (params.get("CallStatus") or "").lower()
            status = STATUS_FROM_PLIVO.get(plivo_status, "failed")
            reason = params.get("HangupCauseName") or plivo_status or "unknown"
            if status == "failed" and plivo_status == "completed":
                reason = "call was answered but the audio stream never connected"
            store.update(
                rec,
                status=status,
                error=None if status in ("no_answer", "busy", "canceled") else reason,
                result={
                    "outcome": "no_conversation",
                    "summary": f"The call was not connected ({reason}).",
                    "commitments": [], "follow_up": [], "ended_by": "carrier", "end_reason": reason,
                    "duration_s": float(params.get("Duration") or 0), "transcript": [], "error": None,
                },
            )
        return Response("OK")

    @app.post("/plivo/machine/{call_id}")
    async def plivo_machine(call_id: str, request: Request) -> Response:
        params = await verified_form(request)
        rec = get_record(call_id)
        is_machine = params.get("Machine", "").lower() == "true"
        store.update(rec, machine_detected=is_machine)
        session = sessions.get(call_id)
        if is_machine and session:
            await session.on_machine_detected()
        return Response("OK")

    @app.post("/plivo/stream-status/{call_id}")
    async def plivo_stream_status(call_id: str, request: Request) -> Response:
        params = await verified_form(request)
        rec = get_record(call_id)
        keep = {k: params[k] for k in ("Event", "StatusReason", "Duration", "Error", "Timestamp") if k in params}
        store.update(rec, stream_events=[*rec.stream_events, keep][-20:])
        return Response("OK")

    @app.websocket("/plivo/stream/{call_id}")
    async def plivo_stream(ws: WebSocket, call_id: str) -> None:
        rec = store.get(call_id)
        token = ws.query_params.get("t", "")
        if not rec or rec.status != "dialing" or rec.stream_token_used or not hmac.compare_digest(token, rec.stream_token):
            await ws.close(code=1008)
            return
        if settings.human_gate == "keypress" and rec.human_confirmed is not True:
            log.warning("refusing stream for call %s: no human confirmation", call_id)
            await ws.close(code=1008)
            return
        sig = ws.headers.get("x-plivo-signature-v3")
        if sig:  # informational only: Plivo's first attempt carried a signature we could not reproduce and was rejected
            uri = f"{settings.ws_url}/plivo/stream/{call_id}?t={token}"
            if not valid_plivo_signature("GET", uri, ws.headers):
                log.info("stream signature did not verify for call %s; relying on the single-use token", call_id)
        store.update(rec, stream_token_used=True)
        await ws.accept()
        session = BridgeSession(rec, brief_from_dict(rec.brief, max_minutes_cap=settings.max_call_minutes), settings, plivo, store, gemini_factory, memory=memory)  # type: ignore[arg-type]
        sessions[call_id] = session
        try:
            await session.run(ws)
        finally:
            sessions.pop(call_id, None)

    return app


def create_default_app() -> FastAPI:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    settings = load_settings()
    have_plivo = settings.plivo_auth_id and settings.plivo_auth_token and settings.plivo_number
    plivo = PlivoApi(settings.plivo_auth_id, settings.plivo_auth_token, settings.plivo_number) if have_plivo else None
    if settings.missing():
        log.warning("not fully configured; missing: %s", ", ".join(settings.missing()))
    memory = CogneeMemory.from_env()
    log.info("Cognee memory: %s", f"saving calls to dataset {memory.dataset}" if memory else "off (COGNEE_API_URL / COGNEE_API_KEY not set)")
    return create_app(settings, plivo, memory=memory)
