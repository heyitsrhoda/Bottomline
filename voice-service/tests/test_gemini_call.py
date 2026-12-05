import asyncio
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from google.genai import types

from brief import OUTCOMES, CallBrief, build_system_instruction, tool_declarations
from gemini_call import GeminiCall


class FakeSession:
    def __init__(self):
        self.tool_responses = []

    async def send_tool_response(self, *, function_responses):
        self.tool_responses.extend(function_responses)


def make_call(**kw):
    events = {"audio": [], "interrupt": 0, "dtmf": [], "end": []}

    async def on_audio(b):
        events["audio"].append(b)

    async def on_interrupt():
        events["interrupt"] += 1

    async def on_dtmf(d):
        events["dtmf"].append(d)

    async def on_end(r):
        events["end"].append(r)

    brief = kw.pop("brief", CallBrief(business_name="Fieldnote Studio", objective="Ask about INV-1045."))
    call = GeminiCall(brief, on_audio=on_audio, on_interrupt=on_interrupt, on_dtmf=on_dtmf, on_end=on_end, client=SimpleNamespace(), **kw)
    call._session = FakeSession()
    call._line, call._speak_ok = "person", True
    return call, events


def tool_msg(name, args, id="1"):
    return types.LiveServerMessage(tool_call=types.LiveServerToolCall(function_calls=[types.FunctionCall(id=id, name=name, args=args)]))


def content_msg(**kw):
    return types.LiveServerMessage(server_content=types.LiveServerContent(**kw))


class BriefTests(unittest.TestCase):
    def test_prompt_contains_brief_and_guardrails(self):
        b = CallBrief(
            business_name="Fieldnote Studio",
            objective="Get a payment date.",
            callee_name="Jess",
            facts=["INV-1045 is $4,800."],
            allowed=["Priority support for one quarter, only if paid in full by Friday."],
        )
        text = build_system_instruction(b)
        for needle in ["Fieldnote Studio", "Get a payment date.", "INV-1045 is $4,800.", "Priority support for one quarter", "Jess", "AI assistant"]:
            self.assertIn(needle, text)

    def test_empty_authority_means_no_authority(self):
        text = build_system_instruction(CallBrief(business_name="X", objective="Y"))
        self.assertIn("You cannot agree to any change", text)

    def test_all_tools_non_blocking_and_outcomes_match(self):
        decls = tool_declarations()[0].function_declarations
        self.assertEqual({d.name for d in decls}, {"send_dtmf", "report_outcome", "end_call"})
        self.assertTrue(all(d.behavior == types.Behavior.NON_BLOCKING for d in decls))
        report = next(d for d in decls if d.name == "report_outcome")
        self.assertEqual(tuple(report.parameters.properties["outcome"].enum), OUTCOMES)


class CallTests(unittest.IsolatedAsyncioTestCase):
    async def test_report_then_end_call_finishes_on_turn_complete(self):
        call, ev = make_call()
        await call.handle_message(content_msg(output_transcription=types.Transcription(text="Hi Jess, ")))
        await call.handle_message(content_msg(output_transcription=types.Transcription(text="when will you pay?")))
        await call.handle_message(content_msg(input_transcription=types.Transcription(text="Friday.")))
        await call.handle_message(content_msg(output_transcription=types.Transcription(text="Thanks, goodbye!")))
        await call.handle_message(tool_msg("report_outcome", {"outcome": "commitment_made", "summary": "Pays Friday.", "commitments": ["pay Friday"]}, "1"))
        await call.handle_message(tool_msg("end_call", {"reason": "done"}, "2"))
        self.assertFalse(call._done.is_set())  # waits for the farewell to finish
        await call.handle_message(content_msg(turn_complete=True))
        r = await call.wait()
        self.assertEqual((r.outcome, r.commitments, r.ended_by), ("commitment_made", ["pay Friday"], "agent"))
        self.assertEqual([(t.speaker, t.text) for t in r.transcript], [("agent", "Hi Jess, when will you pay?"), ("callee", "Friday."), ("agent", "Thanks, goodbye!")])
        self.assertEqual(len(ev["end"]), 1)
        self.assertTrue(all(fr.scheduling == types.FunctionResponseScheduling.SILENT for fr in call._session.tool_responses))

    async def test_end_call_without_report_is_bounced_once(self):
        call, _ = make_call()
        await call.handle_message(content_msg(output_transcription=types.Transcription(text="Thanks, bye!")))
        await call.handle_message(tool_msg("end_call", {"reason": "bye"}, "1"))
        self.assertIsNone(call._ending)
        self.assertIn("error", call._session.tool_responses[-1].response)
        await call.handle_message(tool_msg("end_call", {"reason": "bye"}, "2"))  # second attempt goes through
        self.assertIsNotNone(call._ending)

    async def test_end_call_without_goodbye_is_bounced_once_and_agent_told_to_speak(self):
        call, _ = make_call()
        await call.handle_message(content_msg(output_transcription=types.Transcription(text="Noted, it was due yesterday, but")))
        await call.handle_message(tool_msg("report_outcome", {"outcome": "goal_achieved", "summary": "ok"}, "1"))
        await call.handle_message(tool_msg("end_call", {"reason": "done"}, "2"))
        self.assertIsNone(call._ending)
        bounce = call._session.tool_responses[-1]
        self.assertIn("goodbye", bounce.response["error"])
        self.assertEqual(bounce.scheduling, types.FunctionResponseScheduling.WHEN_IDLE)  # the agent must react by speaking
        await call.handle_message(tool_msg("end_call", {"reason": "done"}, "3"))  # never traps the call forever
        self.assertIsNotNone(call._ending)

    async def test_voicemail_needs_no_goodbye(self):
        call, _ = make_call()
        await call.handle_message(content_msg(output_transcription=types.Transcription(text="Please call us back. Thanks!")))
        await call.handle_message(tool_msg("report_outcome", {"outcome": "voicemail", "summary": "left message"}, "1"))
        await call.handle_message(tool_msg("end_call", {"reason": "voicemail"}, "2"))
        self.assertIsNotNone(call._ending)

    async def test_call_ends_anyway_if_model_ignores_a_bounce(self):
        import gemini_call
        gemini_call.BOUNCE_FAILSAFE_S = 0.05
        call, ev = make_call()
        await call.handle_message(content_msg(output_transcription=types.Transcription(text="Noted, but")))
        await call.handle_message(tool_msg("report_outcome", {"outcome": "goal_achieved", "summary": "ok"}, "1"))
        await call.handle_message(tool_msg("end_call", {"reason": "done"}, "2"))  # bounced; model never retries
        r = await asyncio.wait_for(call.wait(), 2)
        self.assertEqual(r.ended_by, "agent")
        self.assertIn("goodbye", r.end_reason)
        self.assertEqual(len(ev["end"]), 1)

    async def test_goodbye_in_the_still_buffered_speech_counts(self):
        call, _ = make_call()
        await call.handle_message(content_msg(output_transcription=types.Transcription(text="Have a great day!")))  # not flushed yet
        await call.handle_message(tool_msg("report_outcome", {"outcome": "goal_achieved", "summary": "ok"}, "1"))
        await call.handle_message(tool_msg("end_call", {"reason": "done"}, "2"))
        self.assertIsNotNone(call._ending)

    async def test_missing_report_falls_back(self):
        call, _ = make_call()
        await call.handle_message(content_msg(input_transcription=types.Transcription(text="stop calling me")))
        await call.hangup("callee_hung_up")
        r = await call.wait()
        self.assertEqual((r.outcome, r.ended_by), ("needs_follow_up", "bridge"))
        self.assertIn("callee_hung_up", r.summary)

    async def test_silence_with_no_report_is_no_conversation(self):
        call, _ = make_call()
        await call.hangup("no answer")
        self.assertEqual((await call.wait()).outcome, "no_conversation")

    async def test_dtmf_validated_and_forwarded(self):
        call, ev = make_call()
        await call.handle_message(tool_msg("send_dtmf", {"digits": "2#"}, "1"))
        await call.handle_message(tool_msg("send_dtmf", {"digits": "rm -rf /"}, "2"))
        self.assertEqual(ev["dtmf"], ["2#"])
        self.assertIn("error", call._session.tool_responses[-1].response)

    async def test_invalid_outcome_rejected(self):
        call, _ = make_call()
        await call.handle_message(tool_msg("report_outcome", {"outcome": "made_a_sale", "summary": "x"}))
        self.assertIsNone(call._report)

    async def test_barge_in_and_audio_forwarded(self):
        call, ev = make_call()
        await call.handle_message(types.LiveServerMessage(server_content=types.LiveServerContent(
            model_turn=types.Content(parts=[types.Part(inline_data=types.Blob(data=b"\x01\x02", mime_type="audio/pcm;rate=24000"))]))))
        await call.handle_message(content_msg(interrupted=True))
        self.assertEqual(ev["audio"], [b"\x01\x02"])
        self.assertEqual(ev["interrupt"], 1)

    async def test_hard_time_limit(self):
        call, ev = make_call(brief=CallBrief(business_name="X", objective="Y", max_minutes=0.001))
        await call._watchdog()
        r = await call.wait()
        self.assertEqual(r.ended_by, "max_duration")
        self.assertEqual(len(ev["end"]), 1)

    async def test_finish_is_idempotent(self):
        call, ev = make_call()
        await call.hangup("a")
        await call.hangup("b")
        self.assertEqual(len(ev["end"]), 1)
        self.assertEqual((await call.wait()).end_reason, "a")


if __name__ == "__main__":
    unittest.main()
