#!/bin/sh
# Install or update swimdump on a Debian 13 server: deploy/deploy.sh user@host
# The server needs /etc/swimdump/collect.env and /etc/swimdump/pack.env (see README).
set -eu
host=$1; cd "$(dirname "$0")/.."
version=1.0.0; name=swimpack-$version-x86_64-linux
npm ci --silent
rsync -a --delete --exclude .git --exclude .wrangler --exclude '*.env' --exclude data ./ "$host:swimdump-new/"
ssh "$host" "set -eu
if [ \"\$(swimpack --version 2>/dev/null)\" != 'swimpack $version' ]; then
  d=\$(mktemp -d); cd \$d
  for f in $name.tar.gz SHA256SUMS; do curl -fsSLO https://github.com/kylemcdonald/swimpack/releases/download/v$version/\$f; done
  sha256sum -c SHA256SUMS; tar xzf $name.tar.gz; sudo install -m755 $name/swimpack /usr/local/bin/swimpack; cd; rm -r \$d
fi
id swimdump >/dev/null 2>&1 || sudo useradd --system --home-dir /var/lib/swimdump --shell /usr/sbin/nologin swimdump
sudo rsync -a --delete --chown=root:root swimdump-new/ /opt/swimdump/
sudo install -m644 /opt/swimdump/deploy/nftables.conf /etc/nftables.conf
sudo systemctl enable -q nftables; sudo nft -f /etc/nftables.conf
sudo install -m644 /opt/swimdump/deploy/*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable -q swimdump-collect@a swimdump-collect@b swimdump-pack
# One collector at a time, each only once the other is reading: the queue keeps messages for just ten seconds.
sudo systemctl restart swimdump-collect@a
sudo systemctl restart swimdump-collect@b
sudo systemctl restart swimdump-pack"
