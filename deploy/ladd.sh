#!/bin/sh
# Copy the LADD lists in data/ladd to the server: deploy/ladd.sh user@host
set -eu
host=$1; cd "$(dirname "$0")/.."
node -e "import('./src/ladd.js').then(({ Lists }) => { const l = new Lists('data/ladd'), d = l.current(); if (!d) throw new Error('there is no current list in data/ladd'); console.log('list of', d + ':', l.lists.at(-1).names.size, 'names'); })"
tar -C data -czf - ladd | ssh "$host" 'set -eu; umask 077; d=$(mktemp -d); tar -C "$d" -xzf -
sudo install -d -m750 -o swimdump -g swimdump /var/lib/swimdump/ladd
sudo install -m640 -o swimdump -g swimdump "$d"/ladd/*-*-*.* /var/lib/swimdump/ladd/; rm -r "$d"'
