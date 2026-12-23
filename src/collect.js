// Reads the SWIM queue and writes every message to the spool. A message is acknowledged, and so
// removed from the queue, only once it is on disk. Any lasting trouble ends the process and the
// service manager starts it again. The queue drops messages after about ten seconds, so two of
// these run side by side: the queue shares its messages between them, and gives everything to one
// while the other is away.
import { execFile } from 'node:child_process';
import solace from 'solclientjs';
import { Spool, slotOf } from './spool.js';

const env = (k) => process.env[k] || (console.error(`missing ${k}`), process.exit(2));
const cfg = { url: env('JMS_CONNECTION_URL'), vpnName: env('MESSAGE_VPN'), userName: env('CONNECTION_USERNAME'), password: env('CONNECTION_PASSWORD') };
const queue = env('QUEUE_NAME');
const FLUSH_MS = 2000, SILENCE_MS = 30e3;

const spool = new Spool(process.env.SPOOL_DIR || 'data/raw', process.env.COLLECTOR || 'a');
// Not awaited: a big file takes longer to repair than the queue waits.
spool.recover().catch((e) => console.error('[spool] recovery failed, will retry at the next start:', e));

let slot = slotOf(Date.now()), lines = [], unacked = [], last = Date.now(), ending = false;
const total = { messages: 0, bytes: 0 };

function flush() {
  if (lines.length) {
    spool.write(slot, lines); // throws when the disk is full: nothing is acknowledged
    const done = unacked;
    lines = []; unacked = [];
    for (const m of done) try { m.acknowledge(); } catch { /* link lost: it will be delivered again */ }
  }
  const now = slotOf(Date.now());
  if (now !== slot) { spool.close(); slot = now; }
}

function finish(why, code) {
  if (ending) return;
  ending = true;
  console.log(`[collect] ${why}; ${total.messages} messages this run`);
  try { flush(); spool.close(); } catch (e) { console.error('[collect]', e); code = 1; }
  try { session.disconnect(); } catch { /* already gone */ }
  setTimeout(() => process.exit(code), 1000);
}

function body(m) {
  const x = m.getXmlContent?.();
  if (x != null) return Buffer.from(x, 'latin1').toString('utf8');
  const sdt = m.getSdtContainer(), b = sdt ? sdt.getValue() : m.getBinaryAttachment();
  return b == null ? '' : typeof b === 'string' ? Buffer.from(b, 'latin1').toString('utf8') : Buffer.from(b).toString('utf8');
}

function onMessage(m) {
  if (ending) return;
  const now = last = Date.now();
  if (slotOf(now) !== slot) flush();
  const props = {}, map = m.getUserPropertyMap();
  if (map) for (const k of map.getKeys()) props[k] = map.getField(k).getValue();
  const line = JSON.stringify([now, props, body(m)]) + '\n';
  lines.push(line); unacked.push(m);
  total.messages++; total.bytes += line.length;
}

const fp = new solace.SolclientFactoryProperties();
fp.profile = solace.SolclientFactoryProfiles.version10;
solace.SolclientFactory.init(fp);
solace.SolclientFactory.setLogLevel(solace.LogLevel.WARN);
const session = solace.SolclientFactory.createSession({ ...cfg, compressionLevel: 1, // the FAA requires compression, and the library has it off by default
  connectRetries: 5, reconnectRetries: 30, reconnectRetryWaitInMsecs: 1000, keepAliveIntervalInMsecs: 2500, keepAliveIntervalsLimit: 3 });

const S = solace.SessionEventCode, C = solace.MessageConsumerEventName;
session.on(S.UP_NOTICE, () => {
  console.log('[collect] session up');
  const consumer = session.createMessageConsumer({ queueDescriptor: { name: queue, type: solace.QueueType.QUEUE }, acknowledgeMode: solace.MessageConsumerAcknowledgeMode.CLIENT });
  consumer.on(C.UP, () => {
    console.log('[collect] reading the queue');
    if (process.env.NOTIFY_SOCKET) execFile('systemd-notify', ['--ready'], (e) => { if (e) console.error('[collect] systemd-notify:', e.message); });
  });
  consumer.on(C.CONNECT_FAILED_ERROR, (e) => finish(`cannot bind to the queue: ${e?.message || e}`, 1));
  consumer.on(C.DOWN_ERROR, (e) => finish(`queue lost: ${e?.message || e}`, 1));
  consumer.on(C.MESSAGE, (m) => { try { onMessage(m); } catch (e) { console.error(e); finish('cannot store a message', 1); } });
  consumer.connect();
});
session.on(S.RECONNECTING_NOTICE, () => console.log('[collect] reconnecting'));
session.on(S.RECONNECTED_NOTICE, () => console.log('[collect] reconnected'));
session.on(S.CONNECT_FAILED_ERROR, (e) => finish(`cannot connect: ${e?.infoStr || e}`, 1));
session.on(S.DOWN_ERROR, (e) => finish(`session down: ${e?.infoStr || e}`, 1));
session.on(S.DISCONNECTED, () => finish('disconnected', 1));
session.connect();

setInterval(() => {
  try { if (!ending) flush(); } catch (e) { console.error(e); finish('cannot write to disk', 1); }
  if (Date.now() - last > SILENCE_MS) finish('no messages for 30 seconds', 1);
}, FLUSH_MS);
setInterval(() => console.log(`[collect] ${total.messages} messages, ${(total.bytes / 1e9).toFixed(2)} GB since start`), 10 * 60e3);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => finish(s, 0));
