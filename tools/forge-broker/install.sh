#!/bin/sh
# Copies the broker out of the checkout: agents edit this repository, and the
# running broker must not pick up their edits.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
lib="$HOME/.local/libexec/lancenuit-forge"
conf="$HOME/.config/lancenuit-forge"
units="$HOME/.config/systemd/user"

install -d -m 0700 "$lib" "$conf"
install -d "$units"
install -m 0500 "$here/forge-broker.py" "$lib/forge-broker.py"
install -m 0644 "$here/lancenuit-forge.service" "$units/lancenuit-forge.service"
if [ ! -e "$conf/config.json" ]; then
	install -m 0600 "$here/config.example.json" "$conf/config.json"
	echo "Edit $conf/config.json: hosts, kinds and allowed projects."
fi
systemctl --user daemon-reload
echo "Installed. Store one token per host, then: systemctl --user enable --now lancenuit-forge"
