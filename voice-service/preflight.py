"""Checks everything needed before the first real call. Never prints secret values.

    ~/venvs/voice/bin/python preflight.py            # config, Plivo account, number, public URL + wss path
    ~/venvs/voice/bin/python preflight.py --gemini   # also open a real Gemini 4 Live session

Start the service first (./serve.sh) so the public URL checks can run.
"""

from __future__ import annotations

import asyncio
import json
import sys
import urllib.request

from config import load_settings

OK, WARN, FAIL = "ok  ", "warn", "FAIL"
failed = False


def report(level: str, msg: str) -> None:
    global failed
    failed = failed or level == FAIL
    print(f"[{level}] {msg}")


def check_config(s) -> None:
    for name, ok in [
        ("PLIVO_AUTH_ID", bool(s.plivo_auth_id)),
        ("PLIVO_AUTH_TOKEN", bool(s.plivo_auth_token)),
        ("PLIVO_PHONE_NUMBER", bool(s.plivo_number)),
        ("DEMO_TO_NUMBER (your phone)", bool(s.allowed_to)),
        ("PUBLIC_URL", bool(s.public_url)),
    ]:
        report(OK if ok else FAIL, f"{name} {'is set' if ok else 'is MISSING (add as a workspace secret, then restart the workspace)'}")
    if s.plivo_number and s.plivo_number in s.allowed_to:
        report(FAIL, "DEMO_TO_NUMBER equals the Plivo number; it must be your own phone")
    if s.allowed_to:
        report(OK, f"calls are allowed only to {len(s.allowed_to)} number(s), ending {', '.join(n[-4:] for n in s.allowed_to)}")


def check_plivo(s) -> None:
    if not (s.plivo_auth_id and s.plivo_auth_token):
        return
    import plivo

    client = plivo.RestClient(s.plivo_auth_id, s.plivo_auth_token)
    try:
        acct = client.account.get()
    except Exception as e:
        report(FAIL, f"Plivo rejected the Auth ID/Token: {e}")
        return
    report(OK, "Plivo credentials are valid")
    credit = getattr(acct, "cash_credits", None)
    if credit is not None:
        try:
            report(OK if float(credit) >= 1 else WARN, f"account credit: ${float(credit):.2f} (a 3-minute call costs about $0.05)")
        except ValueError:
            pass
    acct_type = getattr(acct, "account_type", None)
    if acct_type:
        report(OK, f"account type: {acct_type}" + (" (trial accounts can only call sandbox-verified numbers)" if "sandbox" in str(acct_type).lower() or "trial" in str(acct_type).lower() else ""))
    if not s.plivo_number:
        return
    try:
        nums = client.numbers.list(limit=20)
        objs = getattr(nums, "objects", None) or nums.get("objects", [])
        mine = [n for n in objs if str(getattr(n, "number", "")).lstrip("+") == s.plivo_number.lstrip("+")]
        if not mine:
            report(FAIL, f"{s.plivo_number} was not found among the numbers on this Plivo account")
        else:
            n = mine[0]
            services = str(getattr(n, "services", "") or getattr(n, "voice_enabled", ""))
            vox = "voice" in services.lower() or getattr(n, "voice_enabled", None) in (True, "true")
            report(OK if vox else WARN, f"{s.plivo_number} is on the account; voice capability: {'yes' if vox else 'could not confirm'}")
    except Exception as e:
        report(WARN, f"could not list numbers ({e})")
    print("       manual: in the Plivo console, confirm your phone is added under Phone Numbers > Sandbox Numbers (trial accounts), and that calling your country is enabled under Voice > Geo Permissions")


def fetch_json(url: str) -> dict:
    with urllib.request.urlopen(url, timeout=10) as r:
        return json.loads(r.read())


async def ws_ping(url: str) -> str:
    import websockets

    async with websockets.connect(url, open_timeout=10) as ws:
        return await asyncio.wait_for(ws.recv(), 10)


def check_public(s) -> None:
    if not s.public_url:
        return
    try:
        h = fetch_json(f"http://localhost:{s.port}/health")
        report(OK, f"service is running locally on port {s.port}")
    except Exception:
        report(FAIL, f"service is not running on port {s.port}; start it with ./serve.sh")
        return
    try:
        fetch_json(f"{s.public_url}/health")
        report(OK, f"public URL answers over HTTPS: {s.public_url}")
    except Exception as e:
        report(FAIL, f"public URL is not reachable ({e}). In Coder open the workspace > Open ports > set port {s.port} to Public")
        return
    try:
        reply = asyncio.run(ws_ping(f"{s.ws_url}/ws-test"))
        report(OK if reply == "pong" else FAIL, "WebSocket works through the public URL (Plivo streams audio this way)")
    except Exception as e:
        report(FAIL, f"WebSocket through the public URL failed ({type(e).__name__}: {e}); a tunnel (cloudflared) may be needed")


async def check_gemini() -> None:
    from brief import CallBrief
    from gemini_call import GeminiCall

    got = asyncio.Event()

    async def on_audio(b: bytes) -> None:
        got.set()

    try:
        async with GeminiCall(CallBrief(business_name="Test", objective="Say hello.", max_minutes=1), on_audio=on_audio) as call:
            await call.start()
            await asyncio.wait_for(got.wait(), 20)
        report(OK, "Gemini 4 Live session opened and returned audio")
    except Exception as e:
        report(FAIL, f"Gemini 4 Live check failed: {type(e).__name__}: {str(e)[:200]}")


if __name__ == "__main__":
    s = load_settings()
    check_config(s)
    check_plivo(s)
    check_public(s)
    if "--gemini" in sys.argv:
        asyncio.run(check_gemini())
    print("\nREADY" if not failed else "\nNOT READY: fix the FAIL lines above")
    sys.exit(1 if failed else 0)
