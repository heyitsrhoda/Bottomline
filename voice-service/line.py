"""Decide, in plain code, what answered the phone from what it said.

The carrier reports "answered" for a person, a voicemail box and a call-screening assistant alike, so
this works on the transcript of the other end's speech. Screening is checked FIRST because Google's
screener greeting also says things like "the person you're trying to reach".
"""

from __future__ import annotations

import re

# An assistant or recording asking the caller to identify themselves, or telling them to hold.
_SCREENING = re.compile(
    r"""(
        record\ your\ name | say\ your\ name | state\ your\ name | tell\ (me|us)\ your\ name
      | (your\ name\ and|name\ and)\ (the\ )?reason | reason\ (for|why)\ (you'?re\ |you\ are\ )?call
      | why\ you'?re\ calling | who'?s\ calling | who\ is\ calling | who\ is\ this\ call
      | screening | call\ screen
      | see\ if\ (this\ person|they|he|she|\w+)\ (is|are)\ (available|there|around)
      | (please\ )?(stay|remain)\ on\ the\ line | please\ hold | hold\ (on|please) | one\ moment
      | let\ me\ (check|see)\ if | (is|are)\ checking | go\ ahead\ and\ (state|say)
    )""",
    re.I | re.X,
)

# A recording telling the caller to leave a message.
_VOICEMAIL = re.compile(
    r"""(
        leave\ (a|your|me\ a|us\ a)?\s*(brief\ |short\ |detailed\ )?(message|name) | please\ leave
      | (after|at)\ the\ (tone|beep|sound) | record\ your\ message
      | voice\ ?mail | mail\ ?box
      | (can'?t|cannot|unable\ to|not\ able\ to)\ (come\ to\ the\ phone|take\ your\ call|answer|take\ (the|your)\ call)
      | (isn'?t|is\ not|is\ currently\ not|aren'?t|are\ not)\ (available|answering|able\ to\ (take|answer))
      | \bunavailable\b | you(?:'ve|\ have)\ reached
      | not\ available\ to\ (take|come|answer)
      | no\ one\ is\ available | nobody\ is\ available
    )""",
    re.I | re.X,
)


def classify_line(text: str) -> str:
    """-> 'call_screening' | 'voicemail' | 'person'."""
    t = " ".join(text.split())
    if _SCREENING.search(t):
        return "call_screening"
    if _VOICEMAIL.search(t):
        return "voicemail"
    return "person"


# The screener (re-)asking the caller to identify themselves.
_ASKS_NAME = re.compile(
    r"""(
        (record|say|state|tell\ (me|us)|give\ (me|us))\ (your|the)\ name | name\ and\ (the\ )?reason
      | reason\ (for|why)\ (you'?re\ |you\ are\ )?call | why\ you'?re\ calling | who'?s\ calling | who\ is\ calling
      | didn'?t\ (catch|hear|get)\ (that|your)
    )""",
    re.I | re.X,
)


def asks_for_name(text: str) -> bool:
    return bool(_ASKS_NAME.search(" ".join(text.split())))
