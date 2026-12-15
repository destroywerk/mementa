#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ ! -x .local/venv/bin/python ]; then
  echo 'Follow the “New installation” steps in FamilyArchive/README.md first.'
  exit 1
fi
host_name=$(scutil --get LocalHostName | tr '[:upper:]' '[:lower:]')
identity=".local/https/$host_name.local"
if [ -f "$identity/server.pem" ] && [ -f "$identity/server.key" ]; then
  set -- --phone-port 8918 --cert "$identity/server.pem" --key "$identity/server.key"
fi
exec .local/venv/bin/python -B receiver.py --folder .local/archive serve --local --port 8917 --family "Family archive" "$@"
