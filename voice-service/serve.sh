#!/bin/sh
# Start the voice service on $PORT (default 8000), logging to ~/logs/voice-service.log.
# Run it in the foreground, or detach it:  setsid nohup ./serve.sh > ~/logs/voice-service.log 2>&1 < /dev/null &
cd "$(dirname "$0")" || exit 1
exec "$HOME/venvs/voice/bin/python" -m uvicorn app:create_default_app --factory --host 0.0.0.0 --port "${PORT:-8000}"
