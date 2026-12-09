/**
 * Always-on server for the GrowUp AI portal.
 *
 * Local:  npm run portal   -> http://127.0.0.1:3100 (embedded PGlite in ./data/pglite)
 * Hosted: NODE_ENV=production npm start   (any always-on host; DATABASE_URL = Supabase)
 * Vercel uses api/index.mjs instead (same handler).
 */
import { createServer } from 'node:http';
import { createPortal } from './portal.mjs';

if (process.env.NODE_ENV !== 'production') process.umask(0o077);
let portal;
try { portal = await createPortal(process.env); }
catch (error) { console.error(error.message); process.exit(1); }

const server = createServer(portal.handler);
server.requestTimeout = 30000;
server.headersTimeout = 15000;
const host = portal.production ? '0.0.0.0' : '127.0.0.1';
server.listen(portal.port, host, () => console.log(portal.production
  ? `GrowUp AI portal listening on port ${portal.port} (${portal.publicOrigin}), database: ${portal.core.store.db.kind}`
  : `GrowUp AI portal: http://127.0.0.1:${portal.port}  (database: ${portal.core.store.db.kind})`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    server.close();
    await portal.close().catch(() => {});
    process.exit(0);
  });
}
