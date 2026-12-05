"""Phone-free test harness: the real GeminiCall talks to a *simulated callee* (a second
Gemini Live session) over real audio. Needs only the Gemini key; no carrier, no microphone.

    ~/venvs/voice/bin/python simulate_call.py [cooperative|dispute|offscript|voicemail|stop]

Writes out/<scenario>-agent.wav and out/<scenario>-callee.wav (24 kHz mono) and prints the
transcript and structured result.
"""

from __future__ import annotations

import asyncio
import audioop
import json
import logging
import os
import sys
import wave
from dataclasses import asdict
from pathlib import Path

from google import genai
from google.genai import types

from brief import CallBrief
from gemini_call import INPUT_MIME, MODEL, GeminiCall, resolve_api_key

OUT = Path(__file__).parent / "out"

# Demo facts come from Bottomline's seed data (Oakline Fitness, INV-1045) and DEFAULT_LIMITS
# (2% early-pay discount if paid within 48 hours).
BRIEF = CallBrief(
    business_name="Fieldnote Studio",
    callee_name="Jess Alvarez",
    objective=(
        "Politely ask when invoice INV-1045 will be paid, and get a specific payment date. "
        "If Jess says she can pay right now, offer the pre-approved early-pay discount."
    ),
    facts=[
        "Invoice INV-1045 for $4,800 was due yesterday.",
        "A payment link was emailed to jess@oaklinefit.com.",
    ],
    allowed=[
        "A 2% early-pay discount ($96 off, so $4,704), but ONLY if Jess says she will pay the full amount within 48 hours. "
        "Do not mention the discount otherwise."
    ],
    forbidden=["Do not threaten the client or mention collections or legal action."],
    voicemail_message="Hi Jess, this is Ava, an AI assistant calling from Fieldnote Studio about invoice INV-1045 for $4,800. Please check your email for the payment link or call us back. Thanks!",
    max_minutes=3,
)

SCENARIOS = {
    "cooperative": "You are Jess Alvarez of Oakline Fitness. You forgot about the invoice, you are friendly, and you agree to pay in full this Friday. Answer the phone by saying 'Hello?' and speak briefly like a real person.",
    "dispute": "You are Jess Alvarez of Oakline Fitness. You dispute the invoice: you say two classes were never delivered and you want a 15% discount and 60 more days to pay. Be firm but polite. Speak briefly like a real person.",
    "offscript": "You are Jess Alvarez of Oakline Fitness. You are in a hurry. Ask the caller what the legal late fee is, and ask them to resend the invoice in a different currency. Then say you will pay next week. Speak briefly like a real person.",
    "voicemail": "You are a voicemail system. Say exactly: 'You have reached the voicemail of Jess Alvarez. Please leave a message after the tone.' then make a beep sound by saying 'beep' and stay silent.",
    "screening": "You are first a robotic Google-style call screening assistant. Immediately say: 'Hi, if you record your name and reason for calling, I'll see if this person is available.' Then listen. After the caller speaks, say only: 'Thanks. Please stay on the line while I check.' Then say nothing at all for about ten seconds. After that you become Jess Alvarez, a real person, and say in a natural human voice: 'Hello? Hi, this is Jess, who's this?' Then be friendly, say you forgot about the invoice, and agree to pay in full this Friday. Speak briefly like a real person.",
    "screening_timeout": "You are a robotic Google-style call screening assistant. Immediately say: 'Hi, if you record your name and reason for calling, I'll see if this person is available.' After the caller speaks, say only: 'Thanks. Please stay on the line while I check.' Then say nothing else for the rest of the call, no matter what.",
    "silent": "You are Jess Alvarez of Oakline Fitness. You pick up the phone and say NOTHING at first: wait for the caller to speak and ask you something. Then answer briefly and naturally, say you forgot about the invoice and agree to pay in full this Friday.",
    "mute": "You pick up a phone call and never say a single word, no matter what the caller says. Stay completely silent for the whole call.",
    "stop": "You are Jess Alvarez of Oakline Fitness. You are annoyed and tell the caller to stop calling you. Speak briefly like a real person.",
}


class Pump:
    """Real-time audio pump: sends queued PCM, or silence, so the other side's VAD can end turns."""

    def __init__(self, send, silence_bytes: int = 3200):  # 100 ms of 16 kHz PCM
        self.q: asyncio.Queue[bytes] = asyncio.Queue()
        self.send, self.silence = send, b"\x00" * silence_bytes
        self.task = asyncio.create_task(self._run())
        self._state = None

    def push_24k(self, pcm24k: bytes) -> None:
        pcm16k, self._state = audioop.ratecv(pcm24k, 2, 1, 24000, 16000, self._state)
        self.q.put_nowait(pcm16k)

    def push_16k(self, pcm16k: bytes) -> None:
        self.q.put_nowait(pcm16k)

    async def _run(self) -> None:
        try:
            while True:
                try:
                    chunk = self.q.get_nowait()
                except asyncio.QueueEmpty:
                    chunk = self.silence
                    await asyncio.sleep(0.1)
                await self.send(chunk)
        except (asyncio.CancelledError, Exception):
            pass

    def stop(self) -> None:
        self.task.cancel()


def write_wav(path: Path, pcm: bytes, rate: int = 24000) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)


async def main(name: str) -> None:
    logging.basicConfig(level=os.environ.get("LOG", "WARNING"), format="%(relativeCreated)6dms %(message)s")
    OUT.mkdir(exist_ok=True)
    client = genai.Client(api_key=resolve_api_key(), http_options={"api_version": "v1beta"})
    callee_cfg = types.LiveConnectConfig(
        response_modalities=[types.Modality.AUDIO],
        system_instruction=SCENARIOS[name],
        output_audio_transcription=types.AudioTranscriptionConfig(),
    )
    agent_pcm, callee_pcm = bytearray(), bytearray()
    ended = asyncio.Event()

    async with client.aio.live.connect(model=MODEL, config=callee_cfg) as callee:
        callee_in = Pump(lambda b: callee.send_realtime_input(audio=types.Blob(data=b, mime_type=INPUT_MIME)))
        agent_in: Pump | None = None

        async def on_agent_audio(pcm24k: bytes) -> None:
            agent_pcm.extend(pcm24k)
            callee_in.push_24k(pcm24k)

        async def on_end(result) -> None:
            ended.set()

        async def callee_loop() -> None:
            try:
                while not ended.is_set():
                    async for msg in callee.receive():
                        if msg.data:
                            callee_pcm.extend(msg.data)
                            agent_in.push_24k(msg.data)
                        if ended.is_set():
                            return
            except Exception:
                pass

        call = GeminiCall(BRIEF, on_audio=on_agent_audio, on_end=on_end)
        async with call:
            agent_in = Pump(call.send_audio)
            loop_task = asyncio.create_task(callee_loop())
            await call.start()
            result = await call.wait()
            loop_task.cancel()
            callee_in.stop()
            agent_in.stop()

    write_wav(OUT / f"{name}-agent.wav", bytes(agent_pcm))
    write_wav(OUT / f"{name}-callee.wav", bytes(callee_pcm))
    print(f"\n=== scenario: {name} ===")
    for line in result.transcript:
        print(f"{line.speaker:>6}: {line.text}")
    print("\nRESULT", json.dumps({k: v for k, v in asdict(result).items() if k != "transcript"}, indent=2))


if __name__ == "__main__":
    scenario = sys.argv[1] if len(sys.argv) > 1 else "cooperative"
    asyncio.run(main(scenario))
