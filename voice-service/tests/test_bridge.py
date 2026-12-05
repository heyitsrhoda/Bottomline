import base64
import json
import sys
import time
import unittest
from pathlib import Path
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi.testclient import TestClient
from plivo.utils.signature_v3 import get_signature_v3, construct_post_url

import audioop

from app import create_app
from audio import L16_16K, MULAW_8K, PlivoCodec, split_chunks
from calls import CallStore
from config import Settings, to_e164
from gemini_call import CallResult

PUBLIC = "https://8000--main--ws--me.example.dev"
MY_PHONE = "+15551230001"
PLIVO_NUMBER = "+15559990000"
TOKEN = "svc-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}
BRIEF = {"business_name": "Fieldnote Studio", "objective": "Ask about INV-1045."}


def settings(**kw):
    base = dict(
        plivo_auth_id="MAXXXX", plivo_auth_token="plivo-secret", plivo_number=PLIVO_NUMBER, allowed_to=[MY_PHONE],
        default_to=MY_PHONE, public_url=PUBLIC, service_token=TOKEN, max_call_minutes=5, human_gate="none",
    )
    base.update(kw)
    return Settings(**base)


class FakePlivo:
    def __init__(self, fail=False):
        self.calls, self.hangups, self.cancels, self.fail = [], [], [], fail

    async def create_call(self, **kw):
        if self.fail:
            raise RuntimeError("Destination number is not verified (sandbox)")
        self.calls.append(kw)
        return "req-uuid-1"

    async def hangup(self, call_uuid):
        self.hangups.append(call_uuid)

    async def cancel(self, request_uuid):
        self.cancels.append(request_uuid)


class FakeGemini:
    """Stands in for GeminiCall: records what the bridge feeds it and lets tests drive its callbacks."""
    instances = []

    def __init__(self, brief, *, on_audio, on_interrupt=None, on_dtmf=None, **kw):
        self.brief, self.on_audio, self.on_interrupt, self.on_dtmf = brief, on_audio, on_interrupt, on_dtmf
        self.heard, self.started, self.injected = [], False, []
        self._done = __import__("asyncio").Event()
        self.result = None
        FakeGemini.instances.append(self)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return None

    async def start(self, **kw):
        self.started = True
        await self.on_audio(b"\x10\x00" * 2400)  # 100 ms of 24 kHz "greeting"

    async def send_audio(self, pcm):
        self.heard.append(pcm)
        if len(self.heard) == 2:  # after two callee frames: agent barges, presses a key, then wraps up
            await self.on_interrupt()
            await self.on_dtmf("1w2")
            self.result = CallResult(outcome="goal_achieved", summary="done", ended_by="agent", end_reason="done")
            self._done.set()

    async def inject_text(self, text):
        self.injected.append(text)

    async def hangup(self, reason):
        self.result = CallResult(outcome="no_conversation", summary="x", ended_by="bridge", end_reason=reason)
        self._done.set()

    async def wait(self):
        await self._done.wait()
        return self.result


def sign(path, params, token="plivo-secret", nonce="n123"):
    uri = PUBLIC + path
    sig = get_signature_v3(token.encode(), construct_post_url(uri, dict(params)), nonce.encode())
    return {"X-Plivo-Signature-V3": sig.decode() if isinstance(sig, bytes) else sig, "X-Plivo-Signature-V3-Nonce": nonce}


def post_plivo(client, path, params, signed=True):
    headers = sign(path, params) if signed else {}
    return client.post(path, content=urlencode(params), headers={**headers, "Content-Type": "application/x-www-form-urlencoded"})


class Base(unittest.TestCase):
    def setUp(self):
        FakeGemini.instances = []
        self.plivo = FakePlivo()
        self.store = CallStore(None)
        self.app = create_app(settings(), self.plivo, self.store, gemini_factory=FakeGemini)
        self.client = TestClient(self.app)

    def place(self, **body):
        body.setdefault("brief", BRIEF)
        return self.client.post("/calls", json=body, headers=AUTH)


class AudioTests(unittest.TestCase):
    def test_mulaw_roundtrip_lengths(self):
        c = PlivoCodec(MULAW_8K)
        ulaw = audioop.lin2ulaw(b"\x00\x10" * 160, 2)  # 20 ms at 8 kHz
        pcm16 = c.to_gemini(ulaw)
        self.assertAlmostEqual(len(pcm16), 640, delta=8)  # 20 ms at 16 kHz, 16-bit
        out = c.from_gemini(b"\x00\x10" * 480)  # 20 ms at 24 kHz
        self.assertAlmostEqual(len(out), 160, delta=8)  # 20 ms of mu-law at 8 kHz = 160 bytes

    def test_l16_passthrough_and_byteswap(self):
        pcm = b"\x01\x02\x03\x04"
        self.assertEqual(PlivoCodec(L16_16K).to_gemini(pcm), pcm)
        self.assertEqual(PlivoCodec(L16_16K, l16_big_endian=True).to_gemini(pcm), b"\x02\x01\x04\x03")

    def test_odd_byte_carried_over(self):
        c = PlivoCodec(L16_16K)
        a = c.from_gemini(b"\x00\x00\x00")  # 3 bytes: one sample + 1 leftover
        b = c.from_gemini(b"\x00")           # completes the second sample
        self.assertGreater(len(a) + len(b), 0)
        self.assertEqual(c._odd, b"")

    def test_split_chunks_even(self):
        parts = split_chunks(b"x" * 20001, 8000)
        self.assertTrue(all(len(p) <= 8000 for p in parts))
        self.assertEqual(b"".join(parts), b"x" * 20001)

    def test_phone_normalisation(self):
        self.assertEqual(to_e164("(415) 555-1234"), "+14155551234")
        self.assertEqual(to_e164("14155551234"), "+14155551234")
        self.assertEqual(to_e164("+44 20 7946 0958"), "+442079460958")
        with self.assertRaises(ValueError):
            to_e164("12345")


class ApiTests(Base):
    def test_requires_bearer_token(self):
        self.assertEqual(self.client.post("/calls", json={"brief": BRIEF}).status_code, 401)
        self.assertEqual(self.client.post("/calls", json={"brief": BRIEF}, headers={"Authorization": "Bearer nope"}).status_code, 401)
        self.assertEqual(self.client.get("/calls/x").status_code, 401)

    def test_places_call_to_default_number(self):
        r = self.place()
        self.assertEqual(r.status_code, 202)
        call = self.plivo.calls[0]
        self.assertEqual(call["to"], MY_PHONE)
        self.assertTrue(call["answer_url"].startswith(f"{PUBLIC}/plivo/answer/"))
        self.assertGreaterEqual(call["time_limit"], 60)  # carrier-side cap exists
        self.assertEqual(self.client.get(f"/calls/{r.json()['call_id']}", headers=AUTH).json()["status"], "dialing")

    def test_allowlist_blocks_other_numbers(self):
        r = self.place(to="+15557654321")
        self.assertEqual(r.status_code, 403)
        self.assertEqual(self.plivo.calls, [])

    def test_bad_brief_and_number_rejected(self):
        self.assertEqual(self.place(brief={"business_name": "X"}).status_code, 422)
        self.assertEqual(self.place(to="abc").status_code, 422)

    def test_one_active_call_at_a_time(self):
        self.assertEqual(self.place().status_code, 202)
        self.assertEqual(self.place().status_code, 409)

    def test_duration_is_capped_server_side(self):
        r = self.place(brief={**BRIEF, "max_minutes": 999})
        rec = self.store.get(r.json()["call_id"])
        self.assertEqual(rec.max_minutes, 5)

    def test_plivo_rejection_is_reported(self):
        app = create_app(settings(), FakePlivo(fail=True), CallStore(None), gemini_factory=FakeGemini)
        r = TestClient(app).post("/calls", json={"brief": BRIEF}, headers=AUTH)
        self.assertEqual(r.status_code, 502)
        self.assertIn("sandbox", r.json()["error"])

    def test_unconfigured_service_says_what_is_missing(self):
        app = create_app(settings(plivo_auth_id=""), None, CallStore(None))
        r = TestClient(app).post("/calls", json={"brief": BRIEF}, headers=AUTH)
        self.assertEqual(r.status_code, 503)
        self.assertIn("PLIVO_AUTH_ID", r.json()["detail"])


class PlivoWebhookTests(Base):
    def start_call(self):
        return self.place().json()["call_id"]

    def test_answer_returns_stream_xml(self):
        cid = self.start_call()
        r = post_plivo(self.client, f"/plivo/answer/{cid}", {"CallUUID": "u1", "From": PLIVO_NUMBER, "To": MY_PHONE})
        self.assertEqual(r.status_code, 200)
        self.assertIn('bidirectional="true"', r.text)
        self.assertIn(f"wss://8000--main--ws--me.example.dev/plivo/stream/{cid}?t=", r.text)
        self.assertIn(MULAW_8K, r.text)

    def test_answer_rejects_unsigned_and_wrongly_signed(self):
        cid = self.start_call()
        self.assertEqual(post_plivo(self.client, f"/plivo/answer/{cid}", {"CallUUID": "u1"}, signed=False).status_code, 403)
        bad = self.client.post(f"/plivo/answer/{cid}", content="CallUUID=u1", headers={**sign(f"/plivo/answer/{cid}", {"CallUUID": "other"}), "Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual(bad.status_code, 403)

    def test_no_answer_marks_call(self):
        cid = self.start_call()
        post_plivo(self.client, f"/plivo/hangup/{cid}", {"CallStatus": "no-answer", "HangupCauseName": "No Answer", "CallUUID": "u1"})
        body = self.client.get(f"/calls/{cid}", headers=AUTH).json()
        self.assertEqual(body["status"], "no_answer")
        self.assertEqual(body["result"]["outcome"], "no_conversation")

    def test_answered_but_stream_never_connected_is_failure(self):
        cid = self.start_call()
        post_plivo(self.client, f"/plivo/hangup/{cid}", {"CallStatus": "completed", "CallUUID": "u1"})
        body = self.client.get(f"/calls/{cid}", headers=AUTH).json()
        self.assertEqual(body["status"], "failed")
        self.assertIn("never connected", body["error"])

    def test_emergency_hangup_before_connect_cancels(self):
        cid = self.start_call()
        self.assertEqual(self.client.post(f"/calls/{cid}/hangup", headers=AUTH).status_code, 200)
        self.assertEqual(self.plivo.cancels, ["req-uuid-1"])


class StreamTests(Base):
    def open_stream(self, cid, token=None, headers=None):
        rec = self.store.get(cid)
        return self.client.websocket_connect(f"/plivo/stream/{cid}?t={token or rec.stream_token}", headers=headers or {})

    START = {"event": "start", "sequenceNumber": 1, "start": {"callId": "call-uuid-9", "streamId": "stream-9", "accountId": "MA", "tracks": ["inbound"], "mediaFormat": {"encoding": "audio/x-mulaw", "sampleRate": 8000}}, "extra_headers": ""}

    def media(self):
        return json.dumps({"event": "media", "streamId": "stream-9", "media": {"track": "inbound", "payload": base64.b64encode(b"\xff" * 160).decode()}})

    def test_rejects_wrong_token(self):
        cid = self.place().json()["call_id"]
        with self.assertRaises(Exception):
            with self.open_stream(cid, token="wrong") as ws:
                ws.receive_text()

    def test_full_stream_lifecycle(self):
        cid = self.place().json()["call_id"]
        with self.open_stream(cid) as ws:
            ws.send_text(json.dumps(self.START))
            first = json.loads(ws.receive_text())  # agent greeting audio
            self.assertEqual(first["event"], "playAudio")
            self.assertEqual(first["media"]["contentType"], "audio/x-mulaw")
            self.assertEqual(first["media"]["sampleRate"], 8000)
            ws.send_text(self.media())
            ws.send_text(self.media())
            events = [json.loads(ws.receive_text()) for _ in range(3)]
            self.assertEqual(events[0], {"event": "clearAudio", "streamId": "stream-9"})  # barge-in
            self.assertEqual(events[1], {"event": "sendDTMF", "dtmf": "1W2"})
            self.assertEqual(events[2]["event"], "checkpoint")  # farewell drain
            ws.send_text(json.dumps({"event": "playedStream", "streamId": "stream-9", "name": events[2]["name"]}))
            time.sleep(0.2)
        rec = self.store.get(cid)
        self.assertEqual(rec.status, "completed")
        self.assertEqual(rec.result["outcome"], "goal_achieved")
        self.assertEqual(self.plivo.hangups, ["call-uuid-9"])  # agent ended it, so we hang up over REST
        self.assertAlmostEqual(len(FakeGemini.instances[0].heard[0]), 640, delta=8)  # 20 ms mu-law 8 kHz -> 16 kHz PCM

    def test_token_is_single_use(self):
        cid = self.place().json()["call_id"]
        with self.open_stream(cid) as ws:
            ws.send_text(json.dumps({"event": "stop"}))
        with self.assertRaises(Exception):
            with self.open_stream(cid) as ws:
                ws.receive_text()

    def test_callee_hangup_ends_call_without_rest_hangup(self):
        cid = self.place().json()["call_id"]
        with self.open_stream(cid) as ws:
            ws.send_text(json.dumps(self.START))
            ws.receive_text()
            ws.send_text(json.dumps({"event": "stop"}))
            time.sleep(0.3)
        rec = self.store.get(cid)
        self.assertEqual(rec.result["ended_by"], "bridge")
        self.assertEqual(rec.result["end_reason"], "callee_hung_up")
        self.assertEqual(self.plivo.hangups, [])  # the carrier already ended the call

    def test_wrong_media_format_fails_and_hangs_up(self):
        cid = self.place().json()["call_id"]
        bad = json.loads(json.dumps(self.START))
        bad["start"]["mediaFormat"] = {"encoding": "audio/x-l16", "sampleRate": 16000}
        with self.open_stream(cid) as ws:
            ws.send_text(json.dumps(bad))
            time.sleep(0.3)
        rec = self.store.get(cid)
        self.assertEqual(rec.status, "failed")
        self.assertEqual(self.plivo.hangups, ["call-uuid-9"])

    def test_machine_detection_notifies_agent(self):
        cid = self.place().json()["call_id"]
        with self.open_stream(cid) as ws:
            ws.send_text(json.dumps(self.START))
            ws.receive_text()
            post_plivo(self.client, f"/plivo/machine/{cid}", {"Machine": "true", "CallUUID": "call-uuid-9"})
            ws.send_text(json.dumps({"event": "stop"}))
            time.sleep(0.2)
        self.assertEqual(len(FakeGemini.instances[0].injected), 1)
        self.assertIn("voicemail", FakeGemini.instances[0].injected[0])
        self.assertTrue(self.store.get(cid).machine_detected)


if __name__ == "__main__":
    unittest.main()
