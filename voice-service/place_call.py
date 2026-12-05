"""Place one call through the running service and wait for the result.

    ~/venvs/voice/bin/python place_call.py                      # calls DEMO_TO_NUMBER with the demo brief
    ~/venvs/voice/bin/python place_call.py --name Praneeth       # how the agent addresses you
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request
from dataclasses import asdict

from brief import demo_brief
from config import load_settings


def request(method: str, url: str, token: str, body: dict | None = None) -> tuple[int, dict]:
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read())
        except Exception:
            return e.code, {"detail": str(e)}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--name", default="Priya", help="name the agent uses for the person it expects to reach")
    ap.add_argument("--minutes", type=float, default=3)
    args = ap.parse_args()
    s = load_settings()
    base = f"http://localhost:{s.port}"
    brief = asdict(demo_brief(args.name, args.minutes))
    status, body = request("POST", f"{base}/calls", s.service_token, {"brief": brief})
    print(f"POST /calls -> {status} {json.dumps(body)}")
    if status != 202:
        return 1
    call_id = body["call_id"]
    print("Your phone should ring. Answer it and talk to the agent...")
    while True:
        _, rec = request("GET", f"{base}/calls/{call_id}?wait=30", s.service_token)
        if rec["status"] not in ("queued", "dialing", "in_progress"):
            break
        print(f"  status: {rec['status']}")
    print(f"\nfinal status: {rec['status']}")
    res = rec.get("result") or {}
    for line in res.get("transcript", []):
        print(f"{line['speaker']:>6}: {line['text']}")
    print("\n" + json.dumps({k: v for k, v in res.items() if k != "transcript"}, indent=2))
    if rec.get("error"):
        print("error:", rec["error"])
    if rec.get("hangup"):
        print("plivo hangup:", rec["hangup"])
    if rec.get("stream_events"):
        print("stream events:", rec["stream_events"])
    return 0 if rec["status"] == "completed" else 2


if __name__ == "__main__":
    sys.exit(main())
