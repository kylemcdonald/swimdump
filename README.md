# swimdump

A continuous public archive of the FAA's SWIM TFMS feeds (flight data, flow information and status), at **https://swimdump.iyoiyo.studio**.

It listens to a SWIM queue around the clock, compresses each half hour with [swimpack](https://github.com/kylemcdonald/swimpack), and stores the files in a public Cloudflare R2 bucket.

## Using the archive

```
curl -O https://swimdump.iyoiyo.studio/2026/12/21/20261221-1400.swimpack
swimpack d 20261221-1400.swimpack 20261221-1400.jsonl
```

- Files are `YYYY/MM/DD/YYYYMMDD-HHMM.swimpack`, named by the UTC half hour in which the messages were received. Each file stands alone.
- `/index.json` lists the months, and `/YYYY/MM/index.json` lists a month's files. Each entry has the size, message count, first and last receive time (Unix milliseconds), SHA-256 of the file and of its contents, and gaps.
- A gap is a silence of more than ten seconds, given as `[from, to]`. The feed itself does not pause that long.
- Each line of an unpacked file is `[receiveMs,{properties},"<xml>"]`.
- The queue drops messages after about ten seconds, so whatever was sent during a longer interruption is missing. A message can occasionally appear twice, because the queue sends it again if the connection drops before it was acknowledged.

This is an independent archive. It is not run or endorsed by the FAA, and it must not be used for navigation or any operational purpose.

## How it works

- `src/collect.js` reads the queue and writes gzipped batches to disk every two seconds. A message is acknowledged only after it is synced to disk, so a crash never loses one that the queue considers delivered. On lasting trouble, or 30 seconds of silence, it exits and systemd restarts it.
- The queue drops messages that wait longer than about ten seconds. Two collectors therefore run side by side and share the queue; when one stops, the other gets everything. The deploy script restarts them one after the other.
- `src/pack.js` takes each finished half hour, merges the collectors' files by receive time, compresses it, decompresses it again to compare checksums, uploads it, and then deletes the raw files. When an upload fails, the raw files stay and it tries again.
- `worker/` is a small Cloudflare Worker that serves the page at `/`, accepts uploads, and rebuilds the JSON lists from the bucket. The server never holds a Cloudflare credential: its upload secret can add archive files but cannot replace or delete them. R2 serves the files directly.
- Every 15 minutes the Worker also checks the age of the newest file. If it is over 75 minutes, it sends a Telegram message, repeats it daily, and sends another when files arrive again. This covers the server, the feed and the uploads alike.

Collecting and packing are separate services, so trouble with packing does not stop collecting.

## Running your own

You need a SWIM subscription from the FAA's [SWIFT portal](https://portal.swim.faa.gov/), a Cloudflare account with a domain, and a Debian 13 server (about 1.6 TB of inbound traffic a month, 2 GB of memory or more). Don't let any other program read the same queue: it would take part of the messages.

1. Change the domain and bucket name in `worker/wrangler.jsonc`, create the bucket, and connect the domain to it:
   ```
   wrangler r2 bucket create swimdump
   wrangler r2 bucket domain add swimdump --domain swimdump.example.com --zone-id ZONE_ID
   cd worker && wrangler deploy && wrangler secret put UPLOAD_SECRET
   wrangler r2 bucket cors set swimdump --file cors.json
   ```
2. On the server, create two files readable only by root:
   ```
   # /etc/swimdump/collect.env
   JMS_CONNECTION_URL=tcps://...:55443
   MESSAGE_VPN=...
   CONNECTION_USERNAME=...
   CONNECTION_PASSWORD=...
   QUEUE_NAME=...

   # /etc/swimdump/pack.env
   UPLOAD_URL=https://swimdump.example.com/upload
   UPLOAD_SECRET=...
   ```
3. Optional, for alerts: `wrangler secret put TELEGRAM_TOKEN` (from @BotFather) and `wrangler secret put TELEGRAM_CHAT` (the numeric chat id), in `worker/`.
4. Run `deploy/deploy.sh user@host`. It installs swimpack, the services, and a firewall that allows only SSH.

Logs: `journalctl -u 'swimdump-collect@*' -u swimdump-pack -f`. Tests: `npm test`, with `swimpack` on the `PATH` or in `SWIMPACK`.

## License

MIT
