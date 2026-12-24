#!/bin/bash -eu
#
# Local authoring server for the lists and pens. Serves the site like
# `python3 -m http.server` and adds the localhost-only editing API.

port="${1:-8000}"
page="${2:-lists/?type=games}"
here="$(cd "$(dirname "$0")" && pwd)"

(sleep 1 && open "http://localhost:$port/$page") &

exec python3 "$here/tools/studio.py" --port "$port"
