import { startRelay } from './server.js'

const port = Number(process.env.PORT ?? 8787)
const token = process.env.RELAY_TOKEN

startRelay({ port, token })
  .then((h) => {
    // eslint-disable-next-line no-console
    console.log(`stickynote relay listening on :${h.port}${token ? ' (token required)' : ''}`)
  })
  .catch((e: unknown) => {
    // eslint-disable-next-line no-console
    console.error('relay failed to start:', e)
    process.exit(1)
  })
