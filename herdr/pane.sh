#!/bin/sh
# The topiary plugin's pane: topiary running --watch, which q or Ctrl-C closes. When it cannot start (not on PATH,
# TOPIARY_URL wrong) the pane stays open on the error until Enter, since Herdr closes a pane whose command exits.
if ! command -v topiary >/dev/null 2>&1; then
  echo "topiary is not on PATH. Run npm link in your Topiary checkout, then toggle this pane again."
elif topiary running --watch; then
  exit 0
fi
echo "Press Enter to close."
read -r _
exit 1
