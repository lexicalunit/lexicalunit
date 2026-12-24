#!/bin/bash -eu
#
# Double-click in Finder to edit the pen catalog. Starts the studio, or just
# opens the page if the studio is already running.

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

if curl -fsS --max-time 2 http://localhost:8000/api/pens/status >/dev/null 2>&1; then
    open "http://localhost:8000/pens/"
else
    exec "$(dirname "$0")/studio.sh" 8000 "pens/"
fi
