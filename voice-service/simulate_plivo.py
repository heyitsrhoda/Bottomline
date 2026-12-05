"""End-to-end rehearsal of the Plivo bridge with NO phone and NO Plivo account.

A fake Plivo (in this script) does what Plivo does: it receives the "place call" request, calls the
signed answer webhook, opens the media WebSocket, sends mu-law 8 kHz frames every 20 ms, and plays
back whatever the agent sends. The "person on the phone" is a second Gemini Live session.
Everything else is the real code: signature checks, bridge, codecs, GeminiCall, tools, hang-up.

    ~/venvs/voice/bin/python simulate_plivo.py [cooperative|dispute|offscript|voicemail|stop]
"""

from __future__ import annotations

import asyncio
import audioop
import base64
import json
import logging
import os
import re
import sys
import wave
from pathlib import Path
from urllib.parse import urlencode

import httpx
import uvicorn
import websockets
from google import genai
from google.genai import types
from plivo.utils.signature_v3 import construct_post_url, get_signature_v3

from app import create_app
from audio import MULAW_8K
from brief import demo_brief
from calls import CallStore
from config import Settings
from gemini_call import INPUT_MIME, MODEL, resolve_api_key
from simulate_call import SCENARIOS, Pump

PORT = 8123
BASE = f"http://127.0.0.1:{PORT}"
TOKEN, PLIVO_TOKEN = "sim-service-token", "sim-plivo-token"
OUT = Path(__file__).parent / "out"


def sign(path: str, params: dict[str, str]) -> dict[str, str]:
    nonce = "sim-nonce"
    sig = get_signature_v3(PLIVO_TOKEN.encode(), construct_post_url(BASE + path, dict(params)), nonce.encode())
    return {"X-Plivo-Signature-V3": sig.decode() if isinstance(sig, bytes) else sig, "X-Plivo-Signature-V3-Nonce": nonce}


class FakePlivo:
    """Stands in for Plivo's REST API + the carrier network + the callee's handset."""

    def __init__(self, scenario: str) -> None:
        self.scenario = scenario
        self.hung_up = asyncio.Event()
        self.heard = bytearray()  # exactly what the handset would play (8 kHz PCM)
        self.events: list[str] = []
        self.task: asyncio.Task | None = None
        self.call_id = ""

    async def create_call(self, *, to, answer_url, hangup_url, machine_url, time_limit, ring_timeout) -> str:
        self.call_id = answer_url.rsplit("/", 1)[1]
        self.task = asyncio.create_task(self._phone(answer_url, hangup_url))
        return "sim-request-uuid"

    async def hangup(self, call_uuid: str) -> None:
        self.events.append("REST hangup")
        self.hung_up.set()

    async def cancel(self, request_uuid: str) -> None:
        self.hung_up.set()

    async def _phone(self, answer_url: str, hangup_url: str) -> None:
        path = answer_url.removeprefix(BASE)
        params = {"CallUUID": "sim-call-uuid", "From": "+15559990000", "To": "+15551230001"}
        async with httpx.AsyncClient() as http:
            r = await http.post(answer_url, content=urlencode(params), headers={**sign(path, params), "Content-Type": "application/x-www-form-urlencoded"})
            r.raise_for_status()
            ws_url = re.search(r">(wss?://[^<]+)<", r.text).group(1).replace("&amp;", "&")
            print("answer XML:", r.text[:240].replace("\n", " "), "...")
            try:
                await self._stream(ws_url)
            finally:
                hp = {"CallStatus": "completed", "CallUUID": "sim-call-uuid", "Duration": "30"}
                hpath = hangup_url.removeprefix(BASE)
                await http.post(hangup_url, content=urlencode(hp), headers={**sign(hpath, hp), "Content-Type": "application/x-www-form-urlencoded"})

    async def _stream(self, ws_url: str) -> None:
        client = genai.Client(api_key=resolve_api_key(), http_options={"api_version": "v1beta"})
        persona = types.LiveConnectConfig(
            response_modalities=[types.Modality.AUDIO],
            system_instruction=SCENARIOS[self.scenario].replace("Jess Alvarez of Oakline Fitness", os.environ.get("SIM_CALLEE", "Jess Alvarez of Oakline Fitness")).replace("Jess", os.environ.get("SIM_CALLEE", "Jess").split()[0]),
            output_audio_transcription=types.AudioTranscriptionConfig(),
        )
        async with client.aio.live.connect(model=MODEL, config=persona) as callee, websockets.connect(ws_url) as ws:
            to_callee = Pump(lambda b: callee.send_realtime_input(audio=types.Blob(data=b, mime_type=INPUT_MIME)))
            await ws.send(json.dumps({
                "event": "start", "sequenceNumber": 1, "extra_headers": "",
                "start": {"callId": "sim-call-uuid", "streamId": "sim-stream", "accountId": "MASIM", "tracks": ["inbound"],
                          "mediaFormat": {"encoding": "audio/x-mulaw", "sampleRate": 8000}},
            }))
            await callee.send_realtime_input(text="[The phone just connected on your end. Begin now, as described.]")
            if self.scenario == "screening":  # the real person eventually picks up
                async def pickup():
                    await asyncio.sleep(28)
                    await callee.send_realtime_input(text="[Now the real Jess picks up. In a natural human voice say: 'Hello? Hi, this is Jess, who is this?' and continue as Jess.]")
                asyncio.create_task(pickup())
            mic = bytearray()  # mu-law bytes waiting to be sent upstream
            callee_state = None

            async def callee_voice():
                nonlocal callee_state
                while True:
                    async for msg in callee.receive():
                        if msg.data:
                            pcm8, callee_state = audioop.ratecv(msg.data, 2, 1, 24000, 8000, callee_state)
                            mic.extend(audioop.lin2ulaw(pcm8, 2))

            async def uplink():  # a real handset sends one 20 ms frame every 20 ms, speech or silence
                seq = 1
                while True:
                    frame = bytes(mic[:160]).ljust(160, b"\xff")
                    del mic[:160]
                    seq += 1
                    await ws.send(json.dumps({"event": "media", "sequenceNumber": seq, "streamId": "sim-stream",
                                              "media": {"track": "inbound", "chunk": seq, "timestamp": str(seq * 20), "payload": base64.b64encode(frame).decode()}}))
                    await asyncio.sleep(0.02)

            async def downlink():
                in_state = None
                async for raw in ws:
                    m = json.loads(raw)
                    ev = m.get("event")
                    if ev == "playAudio":
                        ulaw = base64.b64decode(m["media"]["payload"])
                        pcm8 = audioop.ulaw2lin(ulaw, 2)
                        self.heard.extend(pcm8)
                        pcm16, in_state = audioop.ratecv(pcm8, 2, 1, 8000, 16000, in_state)
                        to_callee.push_16k(pcm16)
                    elif ev == "checkpoint":  # the real thing replies once the queue has played out
                        self.events.append("checkpoint")
                        await ws.send(json.dumps({"event": "playedStream", "streamId": "sim-stream", "name": m["name"]}))
                    elif ev in ("clearAudio", "sendDTMF"):
                        self.events.append(ev)

            tasks = [asyncio.create_task(t()) for t in (callee_voice, uplink, downlink)]
            try:
                await asyncio.wait([asyncio.create_task(self.hung_up.wait()), *tasks], return_when=asyncio.FIRST_COMPLETED, timeout=240)
            finally:
                for t in tasks:
                    t.cancel()
                to_callee.stop()
                await ws.send(json.dumps({"event": "stop"})) if ws.state.name == "OPEN" else None


async def main(scenario: str) -> int:
    OUT.mkdir(exist_ok=True)
    if scenario == "screening_timeout":
        import gemini_call
        gemini_call.SCREENING_WAIT_S = 20.0
    logging.basicConfig(level=os.environ.get("LOG", "WARNING"), format="%(relativeCreated)6dms %(name)s %(message)s")
    settings = Settings(
        plivo_auth_id="MASIM", plivo_auth_token=PLIVO_TOKEN, plivo_number="+15559990000", allowed_to=["+15551230001"],
        default_to="+15551230001", public_url=BASE, service_token=TOKEN, content_type=MULAW_8K, max_call_minutes=3, human_gate="none",
    )
    fake = FakePlivo(scenario)
    from memory import CogneeMemory
    real = CogneeMemory.from_env()
    memory = CogneeMemory(real.url, real.api_key, "bottomline_sim_test") if real and os.environ.get("SIM_MEMORY") else None
    app = create_app(settings, fake, CallStore(None), memory=memory)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=PORT, log_level="warning"))
    serve = asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.1)
    try:
        async with httpx.AsyncClient(timeout=90) as http:
            auth = {"Authorization": f"Bearer {TOKEN}"}
            from dataclasses import asdict

            brief = json.load(open(os.environ["SIM_BRIEF"]))["brief"] if os.environ.get("SIM_BRIEF") else asdict(demo_brief("Jess Alvarez", 3))
            r = await http.post(f"{BASE}/calls", json={"brief": brief}, headers=auth)
            print("POST /calls ->", r.status_code, r.json())
            cid = r.json()["call_id"]
            rec = {}
            for _ in range(10):
                rec = (await http.get(f"{BASE}/calls/{cid}?wait=30", headers=auth)).json()
                if rec["status"] not in ("queued", "dialing", "in_progress"):
                    break
    finally:
        if memory:
            await asyncio.sleep(10)  # let the background Cognee save finish
        server.should_exit = True
        await serve
    with wave.open(str(OUT / f"plivo-sim-{scenario}-phone.wav"), "wb") as w:
        w.setnchannels(1), w.setsampwidth(2), w.setframerate(8000), w.writeframes(bytes(fake.heard))
    print(f"\n=== scenario: {scenario}  final status: {rec['status']} ===")
    res = rec.get("result") or {}
    for line in res.get("transcript", []):
        print(f"{line['speaker']:>6}: {line['text']}")
    print("\n" + json.dumps({k: v for k, v in res.items() if k != "transcript"}, indent=2))
    print("carrier events seen by the 'phone':", fake.events)
    print("hangup callback stored:", rec.get("hangup"))
    return 0 if rec["status"] == "completed" else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "cooperative")))
