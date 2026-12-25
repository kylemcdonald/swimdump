# swimdump

An independent, continuous archive of messages about flights and traffic flow in US airspace, at **https://swimdump.iyoiyo.studio**.

It listens to a SWIM queue (the TFMS flight, flow and status messages) around the clock, takes out the aircraft whose owners asked for privacy, compresses each half hour with [swimpack](https://github.com/kylemcdonald/swimpack), and stores the files in a public Cloudflare R2 bucket. [swimmap](https://github.com/kylemcdonald/swimmap) shows the same feed live, at https://swimmap.iyoiyo.studio.

## Terms of use

- This is not FAA data. The messages were received through a SWIM subscription, then filtered and repackaged. The FAA does not run, endorse or vouch for this archive.
- It must not be used for navigation or any other operational purpose, or as the sole source for anything related to aviation safety, law enforcement or a court case.
- Aircraft on the FAA's [LADD](https://www.faa.gov/pilots/ladd) list are removed. If you show or pass on anything from here, you must also leave out the aircraft on the current list. Files are replaced when aircraft join the list, so use the latest version of each.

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
- A message often covers several flights. Withheld flights are cut out of it, so it can hold fewer flights than were sent. A message about withheld flights only is missing.

## How it works

- `src/collect.js` reads the queue and writes gzipped batches to disk every two seconds. A message is acknowledged only after it is synced to disk, so a crash never loses one that the queue considers delivered. On lasting trouble, or 30 seconds of silence, it exits and systemd restarts it.
- The queue drops messages that wait longer than about ten seconds. Two collectors therefore run side by side and share the queue; when one stops, the other gets everything. The deploy script restarts them one after the other.
- `src/pack.js` takes each finished half hour, merges the collectors' files by receive time, splits it by the LADD list (see below), compresses both parts, decompresses them again to compare checksums, uploads them, and then deletes the raw files. When an upload fails, the raw files stay and it tries again.
- `worker/` is a small Cloudflare Worker that serves the page at `/`, accepts uploads, and rebuilds the JSON lists from the bucket. Files without a recent LADD list go to the private bucket. The server never holds a Cloudflare credential: its upload secret can add archive files but cannot replace or delete them. Setting `PUBLIC` to `off` in `worker/wrangler.jsonc` puts the whole site behind a password at once, while uploads go on. Set the password with `wrangler secret put SITE_PASSWORD`; any user name works. Whoever knows it also sees the half hours that are held back unfiltered, so don't share it.
- Every 15 minutes the Worker also checks the age of the newest file. If it is over 75 minutes, it sends a Telegram message, repeats it daily, and sends another when files arrive again. This covers the server, the feed and the uploads alike.

## Leaving out LADD aircraft

`src/ladd.js` compares every message with the FAA's list of registrations and call signs:

- Each flight in a message is checked on its own and cut out if it is listed. If a listed aircraft is named anywhere else in a message, such as in an advisory, the whole message is withheld.
- Names without digits, such as the Canadian `CGUWT`, count only where a message gives a call sign, because route fixes and airports have names like that too.
- Prefixes count (`LN123AB` is `N123AB`), and so do padded flight numbers. A flight that changes its call sign stays withheld.
- The untouched original of every withheld or trimmed message goes into a second file, in a private bucket without a public address.
- A second, separate check reads the finished public file and stops the upload if it finds a listed call sign.
- Without a list, or with one older than 43 days, nothing is published. Half hours are then kept whole in the private bucket. The Worker enforces this too, and sends a Telegram message when the list is over 14 days old.

The lists come from [FAA-LADD-Archive](https://github.com/Jxck-S/FAA-LADD-Archive), which commits each weekly list as the FAA sends it out. `src/source.js` looks for a new one every hour and saves it as `/var/lib/swimdump/ladd/YYYY-MM-DD.txt`, for use from the next half hour on. The older ones are kept: what was recorded while an aircraft was listed stays private. A list that has lost more than 5% of the names is refused, because an incomplete list would make listed aircraft public; the one before stays in use until a corrected one appears.

Files that are already public are not filtered again by themselves. `node tools/archive.js` does that with the newest list, and also splits half hours that were held back. It needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, so run it on your own computer. Try `--dry-run` first.

## Services

Collecting and packing are separate services, so trouble with packing does not stop collecting.

## Running your own

You need a SWIM subscription from the FAA's [SWIFT portal](https://portal.swim.faa.gov/), a Cloudflare account with a domain, and a Debian 13 server (about 1.6 TB of inbound traffic a month, 2 GB of memory or more). Don't let any other program read the same queue: it would take part of the messages.

1. Change the domain and bucket name in `worker/wrangler.jsonc`, create the bucket, and connect the domain to it:
   ```
   wrangler r2 bucket create swimdump
   wrangler r2 bucket create swimdump-private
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
