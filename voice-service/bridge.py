"""One Plivo audio stream <-> one Gemini 4 Live call.

Flow: Plivo opens the WebSocket after the callee answers and sends `start`; we connect Gemini, the
agent greets, and from then on `media` frames go to Gemini and Gemini's speech goes back as
`playAudio`. Barge-in -> `clearAudio`. When the agent ends the call we wait for the farewell to
finish playing (a `checkpoint`) before hanging up over the REST API, so it is never cut off.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from typing import Any, Callable

from starlette.websockets import WebSocket, WebSocketDisconnect

from audio import PlivoCodec, split_chunks
from brief import CallBrief
from calls import CallRecord, CallStore, result_to_dict
from config import Settings
from gemini_call import CallResult, GeminiCall
from memory import CogneeMemory, save_in_background
from plivo_client import PlivoApiProtocol

log = logging.getLogger("voice.bridge")

START_TIMEOUT_S = 10.0
DRAIN_TIMEOUT_S = 12.0  # max wait for the farewell to finish playing
END_CHECKPOINT = "call-end"
VOICEMAIL_NOTE = (
    "[Automated notice: this call was answered by an answering machine or voicemail, not a person. "
    "Do not wait for a reply. Leave your voicemail message now, say goodbye, then call report_outcome "
    "with outcome voicemail, then end_call.]"
)


class BridgeSession:
    def __init__(
        self,
        rec: CallRecord,
        brief: CallBrief,
        settings: Settings,
        plivo: PlivoApiProtocol,
        store: CallStore,
        gemini_factory: Callable[..., GeminiCall] = GeminiCall,
        memory: CogneeMemory | None = None,
    ) -> None:
        self.rec, self.brief, self.settings, self.plivo, self.store = rec, brief, settings, plivo, store
        self._factory = gemini_factory
        self._memory = memory
        self._ws: WebSocket | None = None
        self._call: GeminiCall | None = None
        self._codec = PlivoCodec(settings.content_type, l16_big_endian=settings.l16_big_endian)
        self._stream_id = ""
        self._send_lock = asyncio.Lock()
        self._played_end = asyncio.Event()
        self._machine_note_sent = False

    # ---- entry point -----------------------------------------------------

    async def run(self, ws: WebSocket) -> None:
        self._ws = ws
        call_uuid = ""
        result: CallResult | None = None
        try:
            start = await self._wait_for_start(ws)
            self._stream_id = start["start"]["streamId"]
            call_uuid = start["start"]["callId"]
            self.store.update(self.rec, status="in_progress", plivo_call_uuid=call_uuid)
            self._check_format(start["start"].get("mediaFormat") or {})

            self._call = self._factory(
                self.brief,
                on_audio=self._on_audio,
                on_interrupt=self._on_interrupt,
                on_dtmf=self._on_dtmf,
                thinking_level=self.settings.gemini_thinking,
                voice=self.settings.gemini_voice,
            )
            async with self._call:
                await self._call.start(human_confirmed=bool(self.rec.human_confirmed))
                reader = asyncio.create_task(self._read_loop(ws), name="plivo-reader")
                result = await self._call.wait()
                await self._drain(result)
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)
        except Exception as e:
            log.exception("bridge failed for call %s", self.rec.call_id)
            result = CallResult(
                outcome="no_conversation",
                summary="The call could not be completed because of a technical error.",
                ended_by="error",
                end_reason="bridge error",
                error=repr(e),
            )
        finally:
            await self._finish(call_uuid, result)

    # ---- plivo -> gemini -------------------------------------------------

    async def _wait_for_start(self, ws: WebSocket) -> dict[str, Any]:
        while True:
            raw = await asyncio.wait_for(ws.receive_text(), START_TIMEOUT_S)
            msg = json.loads(raw)
            if msg.get("event") == "start":
                return msg

    def _check_format(self, fmt: dict[str, Any]) -> None:
        enc, rate = str(fmt.get("encoding", "")), int(fmt.get("sampleRate") or 0)
        if enc != self._codec.fmt.encoding or rate != self._codec.fmt.rate:
            raise RuntimeError(f"Plivo is streaming {enc}@{rate}, expected {self._codec.fmt.encoding}@{self._codec.fmt.rate}")

    async def _read_loop(self, ws: WebSocket) -> None:
        assert self._call
        try:
            while True:
                msg = json.loads(await ws.receive_text())
                ev = msg.get("event")
                if ev == "media":
                    m = msg.get("media") or {}
                    if m.get("track", "inbound") == "inbound":
                        await self._call.send_audio(self._codec.to_gemini(base64.b64decode(m["payload"])))
                elif ev == "playedStream" and msg.get("name") == END_CHECKPOINT:
                    self._played_end.set()
                elif ev == "dtmf":
                    log.info("callee pressed %s", (msg.get("dtmf") or {}).get("digit"))
                elif ev == "stop":
                    await self._call.hangup("callee_hung_up")
                    return
        except WebSocketDisconnect:
            await self._call.hangup("stream_disconnected")
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log.exception("plivo read loop failed")
            await self._call.hangup(f"stream_error: {e!r}")

    # ---- gemini -> plivo -------------------------------------------------

    async def _send(self, payload: dict[str, Any]) -> None:
        if self._ws is None:
            return
        async with self._send_lock:
            try:
                await self._ws.send_text(json.dumps(payload))
            except Exception:
                log.debug("send failed (socket closed)", exc_info=True)

    async def _on_audio(self, pcm24k: bytes) -> None:
        wire = self._codec.from_gemini(pcm24k)
        fmt = self._codec.fmt
        for chunk in split_chunks(wire):
            await self._send(
                {"event": "playAudio", "media": {"contentType": fmt.encoding, "sampleRate": fmt.rate, "payload": base64.b64encode(chunk).decode()}}
            )

    async def _on_interrupt(self) -> None:
        self._codec.reset_output()
        await self._send({"event": "clearAudio", "streamId": self._stream_id})

    async def _on_dtmf(self, digits: str) -> None:
        await self._send({"event": "sendDTMF", "dtmf": digits.upper()})

    async def on_machine_detected(self) -> None:
        """Plivo's answering-machine detection fired."""
        if self._call and not self._machine_note_sent:
            self._machine_note_sent = True
            await self._call.inject_text(VOICEMAIL_NOTE)

    # ---- wrap-up ---------------------------------------------------------

    async def _drain(self, result: CallResult) -> None:
        """Let the farewell finish playing before we hang up."""
        if result.ended_by != "agent":
            return
        await self._send({"event": "checkpoint", "streamId": self._stream_id, "name": END_CHECKPOINT})
        try:
            await asyncio.wait_for(self._played_end.wait(), DRAIN_TIMEOUT_S)
        except asyncio.TimeoutError:
            log.warning("farewell did not confirm playback within %ss; hanging up", DRAIN_TIMEOUT_S)

    async def _finish(self, call_uuid: str, result: CallResult | None) -> None:
        carrier_ended = bool(result and result.ended_by == "bridge")
        if call_uuid and not carrier_ended:
            try:
                await self.plivo.hangup(call_uuid)
            except Exception:
                log.warning("hangup request failed for call %s (it may already be over)", self.rec.call_id, exc_info=True)
        if result is not None:
            self.store.update(self.rec, status="completed" if not result.error else "failed", result=result_to_dict(result), error=result.error)
            save_in_background(self._memory, self.rec.public())
        elif self.rec.status == "in_progress":
            self.store.update(self.rec, status="failed", error="stream closed without a result")
        if self._ws is not None:
            try:
                await self._ws.close()
            except Exception:
                pass
