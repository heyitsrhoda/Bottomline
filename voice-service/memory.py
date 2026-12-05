"""Save finished calls to Cognee so any other agent can read what was said.

Each call becomes one plain-text document (who, why, outcome, commitments, follow-ups, then the full
transcript) added to a single dataset. Cognee builds a knowledge graph from it, and `recall` answers
questions across every call. Saving happens in the background after the call is over; a failure is
logged and never affects the call.

    python memory.py backfill          # save every stored call that has a transcript
    python memory.py recall "what did Praneeth promise?"
"""

from __future__ import annotations

import asyncio
import json
import logging
import sys
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from config import env_ci

log = logging.getLogger("voice.memory")

DEFAULT_DATASET = "bottomline_conversations"
TIMEOUT_S = 120.0


def format_call(rec: dict[str, Any]) -> str | None:
    """A call record (CallRecord.public() or asdict) -> the text stored in Cognee. None if there is nothing to store."""
    result = rec.get("result") or {}
    transcript = result.get("transcript") or []
    if not transcript:
        return None
    brief = rec.get("brief") or {}
    business = brief.get("business_name") or "the business"
    agent = brief.get("agent_name") or "Ava"
    callee = brief.get("callee_name") or "the callee"
    when = datetime.fromtimestamp(rec.get("created_at") or time.time(), tz=timezone.utc).strftime("%Y-%m-%d %H:%M UTC")

    def bullets(items: list[str], empty: str) -> str:
        return "\n".join(f"- {i}" for i in items) if items else f"- {empty}"

    lines = "\n".join(
        f"{agent} (AI agent for {business}): {t['text']}" if t["speaker"] == "agent" else f"{callee}: {t['text']}"
        for t in transcript
    )
    return f"""Outbound phone call {rec.get('call_id')} on {when}.
{agent}, an AI voice agent working for {business}, called {callee}.
Objective of the call: {brief.get('objective', '')}
Facts the agent was given: {' '.join(brief.get('facts') or []) or 'none'}
Outcome: {result.get('outcome')}. Line type: {result.get('line_type')}. Duration: {result.get('duration_s')} seconds. Call ended by: {result.get('ended_by')} ({result.get('end_reason')}).
Summary: {result.get('summary')}
Commitments made by {callee}:
{bullets(result.get('commitments') or [], 'none')}
Follow-up the business must handle:
{bullets(result.get('follow_up') or [], 'none')}

Transcript of the call between {agent} and {callee}:
{lines}
"""


class CogneeMemory:
    def __init__(self, url: str, api_key: str, dataset: str = DEFAULT_DATASET) -> None:
        self.url, self.api_key, self.dataset = url.rstrip("/"), api_key, dataset

    @classmethod
    def from_env(cls) -> "CogneeMemory | None":
        url, key = env_ci("COGNEE_API_URL", "COGNEE_BASE_URL", "COGNEE_SERVICE_URL"), env_ci("COGNEE_API_KEY")
        if not url or not key or env_ci("COGNEE_ENABLED").lower() in ("0", "false", "no"):
            return None
        return cls(url, key, env_ci("COGNEE_DATASET") or DEFAULT_DATASET)

    def _headers(self) -> dict[str, str]:
        return {"X-Api-Key": self.api_key}

    async def remember(self, text: str) -> dict[str, Any]:
        async with httpx.AsyncClient(timeout=TIMEOUT_S) as http:
            r = await http.post(
                f"{self.url}/api/v1/remember",
                headers=self._headers(),
                data={"datasetName": self.dataset, "raw_data": text, "run_in_background": "true"},
            )
            r.raise_for_status()
            return r.json()

    async def recall(self, query: str, top_k: int = 10) -> Any:
        async with httpx.AsyncClient(timeout=TIMEOUT_S) as http:
            r = await http.post(
                f"{self.url}/api/v1/recall",
                headers=self._headers(),
                json={"query": query, "datasets": [self.dataset], "topK": top_k},
            )
            r.raise_for_status()
            return r.json()

    async def save_call(self, rec: dict[str, Any]) -> bool:
        """Save one finished call. Never raises."""
        text = format_call(rec)
        if text is None:
            return False
        for attempt in (1, 2, 3):
            try:
                out = await self.remember(text)
                log.info("saved call %s to Cognee dataset %s: %s", rec.get("call_id"), self.dataset, str(out)[:200])
                return True
            except Exception as e:
                log.warning("saving call %s to Cognee failed (attempt %d): %r", rec.get("call_id"), attempt, e)
                await asyncio.sleep(2 * attempt)
        return False


def save_in_background(memory: CogneeMemory | None, rec_public: dict[str, Any]) -> None:
    if memory is None:
        return
    task = asyncio.create_task(memory.save_call(rec_public), name=f"cognee-save-{rec_public.get('call_id')}")
    task.add_done_callback(lambda t: t.cancelled() or t.exception())  # keep the loop from warning about unretrieved errors


async def _main(argv: list[str]) -> int:
    mem = CogneeMemory.from_env()
    if mem is None:
        print("Cognee is not configured: set COGNEE_API_URL and COGNEE_API_KEY.")
        return 1
    if argv[:1] == ["backfill"]:
        from pathlib import Path

        raw = json.loads((Path(__file__).parent / "data" / "calls.json").read_text())
        saved = 0
        for rec in raw:
            ok = await mem.save_call(rec)
            print(rec["call_id"], "saved" if ok else "skipped (no transcript or failed)")
            saved += ok
        print(f"{saved} call(s) saved to dataset {mem.dataset}")
        return 0
    if argv[:1] == ["recall"] and len(argv) > 1:
        print(json.dumps(await mem.recall(" ".join(argv[1:])), indent=2)[:6000])
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(name)s %(message)s")
    sys.exit(asyncio.run(_main(sys.argv[1:])))
