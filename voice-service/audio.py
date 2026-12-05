"""Audio conversion between a Plivo stream and Gemini 4 Live.

Plivo -> Gemini needs 16 kHz mono 16-bit little-endian PCM.
Gemini -> Plivo gives 24 kHz mono 16-bit little-endian PCM.

Plivo's default (and recommended) format is mu-law 8 kHz. 16 kHz linear PCM is also supported by
Plivo; its byte order is not documented, so `l16_big_endian` is a switch in case it turns out to be
network order.

One PlivoCodec per call: the resamplers keep state so chunk boundaries don't click.
"""

from __future__ import annotations

import audioop
from dataclasses import dataclass

MULAW_8K = "audio/x-mulaw;rate=8000"
L16_16K = "audio/x-l16;rate=16000"
SUPPORTED = (MULAW_8K, L16_16K)

GEMINI_IN_RATE = 16000
GEMINI_OUT_RATE = 24000
MAX_CHUNK_BYTES = 8000  # Plivo recommends playAudio payloads <= 16 KB base64


@dataclass(frozen=True)
class WireFormat:
    content_type: str  # value for <Stream contentType=...>
    encoding: str      # value for playAudio media.contentType
    rate: int          # value for playAudio media.sampleRate


def wire_format(content_type: str) -> WireFormat:
    if content_type == MULAW_8K:
        return WireFormat(content_type, "audio/x-mulaw", 8000)
    if content_type == L16_16K:
        return WireFormat(content_type, "audio/x-l16", 16000)
    raise ValueError(f"unsupported Plivo content type {content_type!r}; use one of {SUPPORTED}")


class PlivoCodec:
    def __init__(self, content_type: str = MULAW_8K, *, l16_big_endian: bool = False) -> None:
        self.fmt = wire_format(content_type)
        self._be = l16_big_endian
        self._in_state = None
        self._out_state = None
        self._odd = b""  # leftover odd byte from Gemini audio

    def to_gemini(self, payload: bytes) -> bytes:
        """Plivo media payload -> 16 kHz PCM for Gemini."""
        if self.fmt.rate == 8000:  # mu-law
            pcm8 = audioop.ulaw2lin(payload, 2)
            pcm16, self._in_state = audioop.ratecv(pcm8, 2, 1, 8000, GEMINI_IN_RATE, self._in_state)
            return pcm16
        if len(payload) % 2:
            payload = payload[:-1]
        return audioop.byteswap(payload, 2) if self._be else payload

    def from_gemini(self, pcm24k: bytes) -> bytes:
        """24 kHz PCM from Gemini -> bytes to put in a Plivo playAudio payload."""
        data = self._odd + pcm24k
        if len(data) % 2:
            data, self._odd = data[:-1], data[-1:]
        else:
            self._odd = b""
        if not data:
            return b""
        pcm, self._out_state = audioop.ratecv(data, 2, 1, GEMINI_OUT_RATE, self.fmt.rate, self._out_state)
        if self.fmt.rate == 8000:
            return audioop.lin2ulaw(pcm, 2)
        return audioop.byteswap(pcm, 2) if self._be else pcm

    def reset_output(self) -> None:
        """Call after clearAudio so stale resampler history isn't mixed into new speech."""
        self._out_state = None
        self._odd = b""


def split_chunks(payload: bytes, size: int = MAX_CHUNK_BYTES) -> list[bytes]:
    size -= size % 2
    return [payload[i : i + size] for i in range(0, len(payload), size)]
