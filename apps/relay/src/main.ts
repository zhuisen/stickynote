import { startRelay } from './server.js'

const port = Number(process.env.PORT ?? 8787)
const token = process.env.RELAY_TOKEN
// persist rooms + blobs so a restart keeps history (audit B22). Override with RELAY_DATA_DIR;
// on the VPS point this at a durable path (e.g. /var/lib/stickynote-relay) in the systemd unit.
const dataDir = process.env.RELAY_DATA_DIR ?? './relay-data'

startRelay({ port, token, dataDir })
  .then((h) => {
    // eslint-disable-next-line no-console
    console.log(`stickynote relay listening on :${h.port}${token ? ' (token required)' : ''} · data: ${dataDir}`)
    // flush the durable log on redeploy/stop — without this, a real shutdown relies only on the
    // 400ms debounce and can lose the last few frames (the graceful close() would otherwise only
    // ever run in tests). systemd sends SIGTERM on `stop`/restart.
    let stopping = false
    const shutdown = (sig: string): void => {
      if (stopping) return
      stopping = true
      // eslint-disable-next-line no-console
      console.log(`relay received ${sig} — flushing and shutting down`)
      h.close()
        .then(() => process.exit(0))
        .catch(() => process.exit(1))
    }
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => shutdown(sig))
  })
  .catch((e: unknown) => {
    // eslint-disable-next-line no-console
    console.error('relay failed to start:', e)
    process.exit(1)
  })
