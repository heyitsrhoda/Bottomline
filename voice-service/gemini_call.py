"""One Gemini 4 Live session = one phone call.

The telephony bridge owns the carrier connection and uses this class like so:

    call = GeminiCall(
        brief,
        on_audio=send_to_carrier,        # async (pcm24k: bytes): model speech, 24 kHz mono 16-bit PCM
        on_interrupt=clear_carrier_buffer,  # async (): callee barged in; drop queued playback
        on_dtmf=press_digits,            # async (digits: str): press keypad digits on the call
        on_end=hang_up_carrier,          # async (result: CallResult): call is over, hang up
    )
    async with call:
        await call.start()               # once the callee has picked up: agent greets first
        ...
        await call.send_audio(pcm16k)    # for every carrier audio chunk: 16 kHz mono 16-bit PCM
        ...
        result = await call.wait()       # CallResult once the call is over

    # If the carrier reports the call ended (callee hung up): await call.hangup("callee_hung_up")

Gemini makes no decisions outside the brief. It can only: talk, press keypad
digits, report an outcome, and end the call. The max duration is enforced here,
not by the prompt.
"""

from __future__ import annotations

import asyncio
import audioop
import inspect
import logging
import os
import re
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from google import genai
from google.genai import types

from brief import OUTCOMES, CallBrief, build_system_instruction, opening_line, screening_intro, tool_declarations, voicemail_text
from line import asks_for_name, classify_line

log = logging.getLogger("voice.gemini")

MODEL = "gemini-4-live"
INPUT_MIME = "audio/pcm;rate=16000"
OUTPUT_RATE = 24000
GOODBYE_GRACE_S = 4.0  # after end_call, wait this long for the farewell audio to finish
BOUNCE_FAILSAFE_S = 6.0  # after a bounced end_call, end the call anyway if the model doesn't retry
# Listening to the line before speaking (all in plain code; the model only speaks when cued).
VOICE_RMS = 300            # 16-bit RMS above this counts as someone making sound
UTT_QUIET_S = 1.0          # this much quiet ends the other end's utterance...
TEXT_SETTLE_S = 0.7        # ...once the transcript has stopped growing for this long
TEXT_ONLY_SETTLE_S = 1.5   # on a noisy line (never quiet), the transcript alone settling this long ends the utterance
TEXT_MAX_S = 6.0           # a callee who never pauses: act on what has been heard after this long
SILENT_PERSON_S = 6.0      # nothing at all heard for this long: assume a quiet person and greet
NO_TEXT_PERSON_S = 3.0     # sound but no transcript for this long: assume a person
SCREENING_PENDING_QUIET_S = 2.5   # screener went quiet without clearly asking for a name: say our intro anyway
SCREENING_WAIT_S = 60.0    # from the screener answering until a person must have picked up
VOICEMAIL_QUIET_S = 2.0    # after the greeting and the beep, wait this long before leaving the message
VOICEMAIL_FALLBACK_S = 25.0
LATE_VOICEMAIL_S = 15.0    # a "person" is re-checked for being a recording during this long
CUE_RETRY_S = 8.0          # a cue that produced no speech is re-sent after this long
OPENER_FOLLOWUP_S = 6.0    # the opener is done and nothing at all was said back for this long: carry on
HOLD_RELEASE_S = 0.4       # the model has started replying and the transcript so far is not a screener/voicemail: let it through
HOLD_MAX_BYTES = 24000 * 2 * 12  # never hold more than ~12 s of model audio
DEAD_AIR_REPLY_S = 4.0     # the person spoke and we have not answered for this long: prod the model
DEAD_AIR_QUIET_S = 8.0     # nobody has said anything for this long: check the person is still there
DEAD_AIR_MAX_NUDGES = 3    # after this many unanswered nudges, give up and end the call
LOOP_S = 0.1
KEY_ENV_NAMES = ("GOOGLE_API_KEY", "GEMINI_API_KEY", "google_api_key", "google_token")
_DTMF = re.compile(r"^[0-9*#wW]{1,20}$")
_GOODBYE = re.compile(r"\b(good-?bye|bye|take care|talk (to you )?soon|have a (great|good|nice|wonderful|lovely)|speak soon)\b", re.I)


def resolve_api_key() -> str:
    for name in KEY_ENV_NAMES:
        value = os.environ.get(name, "").strip()
        if value:
            return value
    raise RuntimeError(f"No Gemini API key found. Set one of: {', '.join(KEY_ENV_NAMES)}")


@dataclass
class TranscriptLine:
    speaker: str  # "agent" or "callee"
    text: str


@dataclass
class CallResult:
    outcome: str
    summary: str
    commitments: list[str] = field(default_factory=list)
    follow_up: list[str] = field(default_factory=list)
    ended_by: str = "agent"  # agent | max_duration | bridge | error
    end_reason: str = ""
    duration_s: float = 0.0
    line_type: str = "unknown"  # last thing the agent identified: person | call_screening | voicemail | ivr | unknown
    screened: bool = False      # call screening answered at some point
    transcript: list[TranscriptLine] = field(default_factory=list)
    error: str | None = None


Callback = Callable[..., Awaitable[None] | None]


async def _call(cb: Callback | None, *args: Any) -> None:
    if cb is None:
        return
    try:
        out = cb(*args)
        if inspect.isawaitable(out):
            await out
    except Exception:
        log.exception("callback %s failed", getattr(cb, "__name__", cb))


class GeminiCall:
    def __init__(
        self,
        brief: CallBrief,
        *,
        on_audio: Callback,
        on_interrupt: Callback | None = None,
        on_dtmf: Callback | None = None,
        on_end: Callback | None = None,
        api_key: str | None = None,
        model: str = MODEL,
        thinking_level: str | None = None,  # None = model default (minimal, lowest latency)
        voice: str | None = None,
        silence_duration_ms: int | None = None,  # how long a pause counts as "callee finished"
        client: Any = None,
    ) -> None:
        self.brief = brief
        self._on_audio, self._on_interrupt, self._on_dtmf, self._on_end = on_audio, on_interrupt, on_dtmf, on_end
        self._model = model
        self._client = client or genai.Client(api_key=api_key or resolve_api_key(), http_options={"api_version": "v1beta"})
        self._config = self._build_config(thinking_level, voice, silence_duration_ms)

        self._cm: Any = None
        self._session: Any = None
        self._tasks: list[asyncio.Task] = []
        self._done = asyncio.Event()
        self._result: CallResult | None = None
        self._started_at = 0.0

        self._transcript: list[TranscriptLine] = []
        self._speaker: str | None = None
        self._buffer = ""

        self._report: dict[str, Any] | None = None
        self._ending: tuple[str, str] | None = None  # (ended_by, reason) once end_call arrives
        self._nagged = False  # end_call was bounced once for a missing report_outcome
        self._nagged_goodbye = False  # ...and once for a missing spoken goodbye
        self._last_audio_at = 0.0
        self._line = "unknown"
        self._screened = False
        self._callee_spoke = False

        # line detection state (see _line_loop)
        self._speak_ok = False        # model audio is dropped while False
        self._last_voice_at = 0.0
        self._utt_text, self._text_at, self._text_first_at = "", 0.0, 0.0
        self._person_at = 0.0
        self._screen_at = 0.0
        self._intro_state = "pending"  # pending -> speaking -> waiting
        self._intro_tries = 0
        self._vm_at = 0.0
        self._vm_state = "waiting"     # waiting -> speaking
        self._window: tuple[str, str] | None = None  # (kind, cue text) of the open speaking window
        self._window_at = 0.0
        self._window_audio = False
        self._cue_tries = 0
        self._opened = False          # the opening sentence has been spoken
        self._opener_done_at = 0.0
        self._held: list[bytes] = []   # model reply generated while we are still working out who answered
        self._held_out, self._held_bytes, self._held_since = "", 0, 0.0
        self._play_end = 0.0          # when the audio we queued to the carrier finishes playing (estimate)
        self._nudges, self._last_nudge_at = 0, 0.0

    # ---- setup -----------------------------------------------------------

    def _build_config(self, thinking_level: str | None, voice: str | None, silence_ms: int | None) -> types.LiveConnectConfig:
        kwargs: dict[str, Any] = dict(
            response_modalities=[types.Modality.AUDIO],
            system_instruction=build_system_instruction(self.brief),
            tools=tool_declarations(),
            input_audio_transcription=types.AudioTranscriptionConfig(),
            output_audio_transcription=types.AudioTranscriptionConfig(),
            context_window_compression=types.ContextWindowCompressionConfig(sliding_window=types.SlidingWindow()),
        )
        if thinking_level:
            kwargs["thinking_config"] = types.ThinkingConfig(thinking_level=thinking_level)
        if voice:
            kwargs["speech_config"] = types.SpeechConfig(
                voice_config=types.VoiceConfig(prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=voice))
            )
        if silence_ms:
            kwargs["realtime_input_config"] = types.RealtimeInputConfig(
                automatic_activity_detection=types.AutomaticActivityDetection(silence_duration_ms=silence_ms)
            )
        return types.LiveConnectConfig(**kwargs)

    async def __aenter__(self) -> "GeminiCall":
        self._cm = self._client.aio.live.connect(model=self._model, config=self._config)
        self._session = await self._cm.__aenter__()
        self._started_at = time.monotonic()
        self._tasks = [
            asyncio.create_task(self._receive_loop(), name="gemini-receive"),
            asyncio.create_task(self._watchdog(), name="gemini-watchdog"),
        ]
        return self

    async def __aexit__(self, *exc: Any) -> None:
        if not self._done.is_set():
            await self._finish("bridge", "session closed", error=repr(exc[1]) if exc[1] else None)
        for t in self._tasks:
            if t is not asyncio.current_task():
                t.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        try:
            await self._cm.__aexit__(None, None, None)
        except Exception:
            log.debug("session close raised", exc_info=True)

    # ---- bridge-facing API ----------------------------------------------

    async def start(self, *, human_confirmed: bool = False) -> None:
        """Begin listening. The agent stays silent until the line detector (_line_loop) knows what answered:
        a person (greet), call screening (say one intro sentence and wait), or voicemail (leave the message).
        human_confirmed=True: a person already proved they are there (pressed 1), so greet immediately."""
        if human_confirmed:
            await self._become_person("callee pressed 1", "[PERSON: a person has confirmed they are on the line. Greet them now.]")
        self._tasks.append(asyncio.create_task(self._line_loop(), name="gemini-line"))

    async def inject_text(self, text: str) -> None:
        """Tell the agent something mid-call (e.g. 'this is voicemail'). Not shown to the callee."""
        if not self._done.is_set():
            await self._session.send_realtime_input(text=text)

    async def send_audio(self, pcm16k: bytes) -> None:
        """Callee audio, 16 kHz mono 16-bit little-endian PCM."""
        if self._done.is_set():
            return
        if audioop.rms(pcm16k, 2) >= VOICE_RMS:
            self._last_voice_at = time.monotonic()
        await self._session.send_realtime_input(audio=types.Blob(data=pcm16k, mime_type=INPUT_MIME))

    async def hangup(self, reason: str = "carrier_ended") -> None:
        """The carrier says the call is over (callee hung up, network drop)."""
        await self._finish("bridge", reason)

    async def wait(self) -> CallResult:
        await self._done.wait()
        assert self._result is not None
        return self._result

    # ---- receive loop ----------------------------------------------------

    async def _receive_loop(self) -> None:
        try:
            while not self._done.is_set():
                got_any = False
                async for msg in self._session.receive():
                    got_any = True
                    await self.handle_message(msg)
                    if self._done.is_set():
                        return
                if not got_any:  # receive() returned immediately: socket is closed
                    await self._finish("error", "gemini session closed", error="receive() ended with no messages")
                    return
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log.exception("gemini receive loop failed")
            await self._finish("error", "gemini connection error", error=repr(e))

    async def handle_message(self, msg: types.LiveServerMessage) -> None:
        if msg.tool_call and msg.tool_call.function_calls:
            await self._handle_tool_calls(msg.tool_call.function_calls)
        if msg.go_away:
            log.warning("gemini go_away: time_left=%s", getattr(msg.go_away, "time_left", None))
        sc = msg.server_content
        if not sc:
            return
        if sc.interrupted:
            self._flush_transcript()
            await _call(self._on_interrupt)
            self._play_end = time.monotonic()
            self._held, self._held_out, self._held_bytes = [], "", 0  # the callee kept talking: that reply is stale
            if self._window and self._window_audio and self._line != "person":
                await self._close_window()  # the other end talked over our scripted line; say no more
        if msg.data:
            if self._speak_ok:
                await self._forward_audio(msg.data)
            elif self._line == "unknown" and self._opener_done_at and self._held_bytes < HOLD_MAX_BYTES:
                if not self._held:
                    self._held_since = time.monotonic()
                self._held.append(msg.data)
                self._held_bytes += len(msg.data)
        if sc.input_transcription and sc.input_transcription.text:
            self._callee_spoke = True
            self._add_text("callee", sc.input_transcription.text)
            if not self._utt_text:
                self._text_first_at = time.monotonic()
            self._utt_text += sc.input_transcription.text
            self._text_at = time.monotonic()
        if sc.output_transcription and sc.output_transcription.text:
            if self._speak_ok:
                self._add_text("agent", sc.output_transcription.text)
            elif self._held:
                self._held_out += sc.output_transcription.text
        idle = sc.interaction_status == types.InteractionStatus.IDLE
        if sc.turn_complete or idle:
            self._flush_transcript()
            if self._window and self._window_audio and self._line != "person":
                await self._close_window()
            if self._ending:
                await self._finish(*self._ending)

    async def _forward_audio(self, data: bytes) -> None:
        now = time.monotonic()
        self._last_audio_at = now
        self._play_end = max(self._play_end, now) + len(data) / 48000  # 24 kHz, 16-bit mono
        if self._window:
            self._window_audio = True
        await _call(self._on_audio, data)

    async def _release_held(self) -> bool:
        """The line is a person: play the reply the model already prepared, with no extra round trip."""
        chunks, out = self._held, self._held_out
        self._held, self._held_out, self._held_bytes = [], "", 0
        if out:
            self._add_text("agent", out)
        for c in chunks:
            await self._forward_audio(c)
        if chunks:
            log.info("released held reply (%.2fs after it started)", time.monotonic() - self._held_since)
        return bool(chunks)

    def _drop_held(self) -> None:
        self._held, self._held_out, self._held_bytes = [], "", 0

    # ---- tools -----------------------------------------------------------

    async def _handle_tool_calls(self, calls: list[types.FunctionCall]) -> None:
        responses = []
        for fc in calls:
            args = dict(fc.args or {})
            log.info("tool call: %s %s", fc.name, args)
            result, scheduling = await self._run_tool(fc.name, args)
            responses.append(
                types.FunctionResponse(id=fc.id, name=fc.name, response=result, scheduling=scheduling)
            )
        if not self._done.is_set():
            await self._session.send_tool_response(function_responses=responses)

    async def _run_tool(self, name: str | None, args: dict[str, Any]) -> tuple[dict[str, Any], types.FunctionResponseScheduling]:
        silent = types.FunctionResponseScheduling.SILENT
        react = types.FunctionResponseScheduling.WHEN_IDLE
        if name in ("send_dtmf", "report_outcome") and self._line != "person":
            return {"error": "Not now: stay silent until the phone system cues you."}, silent
        if name == "send_dtmf":
            digits = str(args.get("digits", ""))
            if not _DTMF.match(digits):
                return {"error": "digits must be 0-9, *, # (max 20)"}, react
            await _call(self._on_dtmf, digits)
            return {"result": "pressed"}, silent
        if name == "report_outcome":
            outcome = str(args.get("outcome", ""))
            if outcome not in OUTCOMES:
                return {"error": f"outcome must be one of {', '.join(OUTCOMES)}"}, react
            follow_up = [str(c) for c in args.get("follow_up") or []]
            if outcome == "needs_follow_up" and not follow_up:
                return {"error": "needs_follow_up requires follow_up: list what the business must do or answer. Call report_outcome again."}, react
            self._report = {
                "outcome": outcome,
                "summary": str(args.get("summary", "")),
                "commitments": [str(c) for c in args.get("commitments") or []],
                "follow_up": follow_up,
            }
            return {"result": "recorded"}, silent
        if name == "end_call":
            if self._line != "person":
                return {"error": "Not now: stay silent until the phone system cues you. It ends the call itself when needed."}, silent
            if not self._report and not self._nagged:
                self._nagged = True
                self._arm_failsafe("agent did not report an outcome")
                return {"error": "Call report_outcome first, then call end_call again."}, silent
            if self._needs_goodbye() and not self._said_goodbye() and not self._nagged_goodbye:
                self._nagged_goodbye = True
                self._arm_failsafe("agent ended the call without a spoken goodbye")
                return {"error": "You have not said goodbye yet. Say a short goodbye out loud now, then call end_call again."}, react
            if not self._ending:
                self._ending = ("agent", str(args.get("reason", "")))
                # Let the farewell audio finish (turn_complete), but never hang forever.
                self._tasks.append(asyncio.create_task(self._grace_end(), name="gemini-grace"))
            return {"result": "ending"}, silent
        return {"error": f"unknown tool {name}"}, react

    def _set_line(self, kind: str, evidence: str) -> None:
        log.info("line type: %s -> %s (%s)", self._line, kind, evidence[:120])
        self._line = kind
        if kind == "call_screening":
            self._screened = True

    def _needs_goodbye(self) -> bool:
        # Nobody to say goodbye to on a voicemail, a menu, or a screener.
        if self._line in ("voicemail", "ivr", "call_screening"):
            return False
        return (self._report or {}).get("outcome") not in ("voicemail", "no_conversation", "not_picked_up")

    def _arm_failsafe(self, reason: str) -> None:
        """After bouncing end_call, don't wait forever if the model never retries."""
        async def go() -> None:
            await asyncio.sleep(BOUNCE_FAILSAFE_S)
            waited = 0.0
            while not self._ending and time.monotonic() - self._last_audio_at < 2.0 and waited < 30:  # never cut off speech
                await asyncio.sleep(0.5)
                waited += 0.5
            if not self._ending:
                await self._finish("agent", reason)

        self._tasks.append(asyncio.create_task(go(), name="gemini-failsafe"))

    def _said_goodbye(self) -> bool:
        """Did the agent say goodbye in its last few utterances (including speech still being transcribed)?"""
        recent = [t.text for t in self._transcript if t.speaker == "agent"][-2:]
        if self._speaker == "agent":
            recent.append(self._buffer)
        return any(_GOODBYE.search(t) for t in recent)

    def _last_agent_said_goodbye(self) -> bool:
        if self._speaker == "agent":
            return bool(_GOODBYE.search(self._buffer))
        last = next((t.text for t in reversed(self._transcript) if t.speaker == "agent"), "")
        return bool(_GOODBYE.search(last))

    async def _grace_end(self) -> None:
        await asyncio.sleep(GOODBYE_GRACE_S)
        if self._ending:
            await self._finish(*self._ending)

    # ---- line detection: listen first, speak only when cued ----------------

    async def _cue(self, text: str) -> None:
        await self._session.send_realtime_input(text=text)

    async def _become_person(self, evidence: str, cue: str) -> None:
        self._set_line("person", evidence)
        self._person_at = time.monotonic()
        self._window = None
        self._speak_ok = True
        self._utt_text = ""
        if not await self._release_held():
            await self._cue(cue)

    async def _open_window(self, kind: str, cue: str, *, retry: bool = False) -> None:
        """Let the model speak ONE scripted utterance. The window closes when its turn completes."""
        self._window, self._window_audio, self._window_at = (kind, cue), False, time.monotonic()
        self._speak_ok = True
        self._utt_text = ""
        self._cue_tries = self._cue_tries + 1 if retry else 0
        await self._cue(cue)

    async def _close_window(self) -> None:
        kind = (self._window or ("", ""))[0]
        if kind == "opener":
            self._opener_done_at = time.monotonic()
        self._window, self._speak_ok = None, self._line == "person"
        if kind != "opener":  # whatever the callee said over the opener still has to be answered
            self._utt_text = ""
        if kind == "intro":
            self._intro_state = "waiting"
        elif kind == "voicemail":
            self._report = {
                "outcome": "voicemail",
                "summary": "Reached voicemail and left the message.",
                "commitments": [],
                "follow_up": [],
            }
            await self._finish("agent", "voicemail message left")

    async def _enter_voicemail(self) -> None:
        was_person = self._line == "person"
        speaking = self._window is not None
        self._set_line("voicemail", "recording heard")
        self._vm_at, self._vm_state = time.monotonic(), "waiting"
        self._window, self._speak_ok, self._utt_text = None, False, ""
        self._drop_held()
        if was_person or speaking:
            await _call(self._on_interrupt)

    async def _enter_screening(self) -> None:
        was_person = self._line == "person"
        self._set_line("call_screening", "screening assistant heard")
        self._drop_held()
        if was_person:
            self._speak_ok, self._window = False, None
            await _call(self._on_interrupt)
        self._screen_at = time.monotonic()
        # Our opening sentence already told the screener who we are; just wait for the person.
        self._intro_state, self._intro_tries = ("waiting", 1) if self._opened else ("pending", 0)

    async def _line_loop(self) -> None:
        try:
            await self._line_loop_inner()
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("line detector failed; falling back to a person")
            if not self._done.is_set() and self._line == "unknown":
                await self._become_person("detector error", "[PERSON: the call is connected. Greet them now.]")

    def _person_cue(self, base: str) -> str:
        if not self._opened:
            return base
        return (
            "[PERSON: a live person answered and has heard your introduction. Respond naturally to what they just said, "
            "confirm you are speaking with the right person if that is not yet clear, and carry on with the call. Do not repeat your introduction.]"
        )

    async def _line_loop_inner(self) -> None:
        t0 = time.monotonic()
        # Speak first, immediately: one sentence that works for a person, a screener and a voicemail alike.
        self._opened = True
        await self._open_window("opener", f'[OPENING: the call just connected. Say exactly this now, then stop and wait for the answer: "{opening_line(self.brief)}"]')
        while not self._done.is_set():
            await asyncio.sleep(LOOP_S)
            now = time.monotonic()
            quiet = now - (self._last_voice_at or t0)
            text = self._utt_text.strip()
            since_text = now - self._text_at
            ended = bool(text) and (
                (quiet >= UTT_QUIET_S and since_text >= TEXT_SETTLE_S)
                or since_text >= TEXT_ONLY_SETTLE_S  # background noise keeps the line "loud": trust the transcript
                or now - self._text_first_at >= TEXT_MAX_S
            )
            line = self._line

            if line == "unknown":
                if self._held and text and since_text >= HOLD_RELEASE_S and not ended and classify_line(text) == "person":
                    await self._become_person("said: " + text[:80], "")  # the model is already answering: let it through
                elif ended:
                    kind = classify_line(text)
                    log.info("first utterance classified %s: %r", kind, text[:160])
                    if kind == "voicemail":
                        await self._enter_voicemail()
                    elif kind == "call_screening":
                        await self._enter_screening()
                    else:
                        await self._become_person("said: " + text[:80], self._person_cue("[PERSON: a live person has answered. Greet them now and begin the call.]"))
                elif self._opener_done_at and self._opened and not text and now - max(self._opener_done_at, self._text_at) >= OPENER_FOLLOWUP_S and (quiet >= 1.5 or now - self._opener_done_at >= 2 * OPENER_FOLLOWUP_S):
                    who = self.brief.callee_name or "the person"
                    await self._become_person("no reply after the opening", (
                        f"[PERSON: someone is on the line and has heard your opening but has not answered. "
                        f"Repeat just the question, briefly: are you speaking with {who}? Then wait. Do not repeat your introduction.]"
                    ))
                elif self._last_voice_at and not text and quiet >= NO_TEXT_PERSON_S:
                    await self._become_person("sound without words", self._person_cue("[PERSON: someone answered. Greet them now and begin the call.]"))
                elif not self._last_voice_at and not text and now - t0 >= (15.0 if self._opened else SILENT_PERSON_S):
                    await self._become_person("silent line", "[PERSON: the line is connected but quiet. Say a short hello and begin the call.]")

            elif line == "call_screening":
                await self._screening_tick(now, quiet, ended, text)

            elif line == "voicemail":
                if self._vm_state == "waiting":
                    if (quiet >= VOICEMAIL_QUIET_S and now - self._vm_at >= 1.5) or now - self._vm_at >= VOICEMAIL_FALLBACK_S:
                        self._vm_state = "speaking"
                        await self._open_window("voicemail", f'[VOICEMAIL: say exactly this message, then stop and stay silent: "{voicemail_text(self.brief)}"]')
                else:
                    await self._retry_cue(now)

            elif line == "person":
                if await self._dead_air_check(now):
                    continue
                if self._report and not self._ending and self._last_agent_said_goodbye() and now - self._last_audio_at >= 8.0 and quiet >= 4.0:
                    await self._finish("agent", "goodbye said and outcome reported, but the agent never ended the call")
                    continue
                if now - self._person_at <= LATE_VOICEMAIL_S:
                    if ended:
                        self._utt_text = ""
                        kind = classify_line(text)
                        if kind == "voicemail":
                            log.info("late voicemail detection: %r", text[:160])
                            await self._enter_voicemail()
                        elif kind == "call_screening":
                            log.info("late screening detection: %r", text[:160])
                            await self._enter_screening()
                else:
                    self._utt_text = ""

    async def _dead_air_check(self, now: float) -> bool:
        """The conversation must never just stop. If nobody is talking, prod the model; if that never helps, end the call."""
        if self._ending or self._done.is_set() or (self._report and self._last_agent_said_goodbye()):
            return False
        if self._text_at > self._last_nudge_at:
            self._nudges = 0  # the other person said something since we last prodded
        callee_waiting = self._text_at > self._last_audio_at
        anchor = max(self._play_end, self._text_at, self._person_at, self._last_nudge_at)
        if now - anchor < (DEAD_AIR_REPLY_S if callee_waiting else DEAD_AIR_QUIET_S):
            return False
        if self._nudges >= DEAD_AIR_MAX_NUDGES:
            spoke = any(t.speaker == "callee" for t in self._transcript) or bool(self._utt_text)
            if not self._report:
                self._report = {
                    "outcome": "needs_follow_up" if spoke else "no_conversation",
                    "summary": "The conversation stalled: " + ("the call went silent before the objective was reached." if spoke else "nobody spoke after the call connected."),
                    "commitments": [],
                    "follow_up": ["Review the transcript and call again if needed."] if spoke else [],
                }
            await self._finish("agent", "dead air: no one was speaking")
            return True
        self._nudges += 1
        self._last_nudge_at = now
        log.info("dead air: nudge %d (callee_waiting=%s)", self._nudges, callee_waiting)
        if callee_waiting:
            await self._cue("[The person has spoken and is waiting for your reply. Answer what they said now, briefly.]")
        else:
            await self._cue("[There has been no answer for a few seconds. Repeat your last question once, in fewer or different words, then wait for the answer. Do not move on to a new topic.]")
        return True

    async def _retry_cue(self, now: float) -> None:
        if self._window and not self._window_audio and now - self._window_at >= CUE_RETRY_S and self._cue_tries < 2:
            kind, cue = self._window
            await self._open_window(kind, cue, retry=True)

    async def _screening_tick(self, now: float, quiet: float, ended: bool, text: str) -> None:
        if now - self._screen_at >= SCREENING_WAIT_S:
            self._report = {
                "outcome": "not_picked_up",
                "summary": f"Call screening answered, but nobody picked up within {SCREENING_WAIT_S:g} seconds.",
                "commitments": [],
                "follow_up": ["Try this person again later."],
            }
            await self._finish("agent", "call screening: nobody picked up")
            return
        if self._intro_state == "pending":
            if (ended and asks_for_name(text)) or (text and quiet >= SCREENING_PENDING_QUIET_S):
                self._intro_state, self._intro_tries = "speaking", 1
                await self._open_window("intro", f'[SCREENING: say exactly this one sentence, then stop and stay silent: "{screening_intro(self.brief)}"]')
        elif self._intro_state == "speaking":
            await self._retry_cue(now)
        elif ended:
            self._utt_text = ""
            kind = classify_line(text)
            log.info("while screened, heard %s: %r", kind, text[:160])
            if kind == "person":
                await self._become_person("said: " + text[:80], "[PERSON: a live person has just come on the line. Greet them now and begin the call.]")
            elif kind == "voicemail":
                await self._enter_voicemail()
            elif asks_for_name(text) and self._intro_tries < 3:
                self._intro_state, self._intro_tries = "speaking", self._intro_tries + 1
                await self._open_window("intro", f'[SCREENING: say exactly this one sentence, then stop and stay silent: "{screening_intro(self.brief)}"]')

    # ---- time limit ------------------------------------------------------

    async def _watchdog(self) -> None:
        await asyncio.sleep(self.brief.max_minutes * 60)
        await self._finish("max_duration", f"hard limit of {self.brief.max_minutes:g} minutes reached")

    # ---- transcript + result --------------------------------------------

    def _add_text(self, speaker: str, text: str) -> None:
        if self._speaker != speaker:
            self._flush_transcript()
            self._speaker = speaker
        self._buffer += text

    def _flush_transcript(self) -> None:
        text = self._buffer.strip()
        if text and self._speaker:
            self._transcript.append(TranscriptLine(self._speaker, text))
        self._buffer, self._speaker = "", None

    async def _finish(self, ended_by: str, reason: str, error: str | None = None) -> None:
        if self._done.is_set():
            return
        self._flush_transcript()
        report = self._report
        if report:
            outcome, summary = report["outcome"], report["summary"]
            commitments, follow_up = report["commitments"], report["follow_up"]
        else:
            spoke = any(line.speaker == "callee" for line in self._transcript)
            outcome = "needs_follow_up" if spoke else "no_conversation"
            summary = f"The call ended without the agent reporting an outcome ({reason}); review the transcript."
            commitments, follow_up = [], []
        self._result = CallResult(
            outcome=outcome,
            summary=summary,
            commitments=commitments,
            follow_up=follow_up,
            ended_by=ended_by,
            end_reason=reason,
            duration_s=round(time.monotonic() - self._started_at, 1),
            line_type=self._line,
            screened=self._screened,
            transcript=list(self._transcript),
            error=error,
        )
        self._done.set()
        await _call(self._on_end, self._result)
