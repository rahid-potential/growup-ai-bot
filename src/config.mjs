/** Settings shared by the core API, the portal and the scripts. */

/**
 * Database location:
 *   DATABASE_URL set   -> that Postgres server (Supabase in production).
 *   otherwise          -> embedded PGlite in PGLITE_DIR (default ./data/pglite).
 */
export function databaseConfig(env = process.env) {
  const url = String(env.DATABASE_URL || '').trim();
  const caCert = env.DATABASE_CA_CERT ? String(env.DATABASE_CA_CERT).replace(/\\n/g, '\n') : undefined;
  if (url) return { url, caCert, poolMax: env.DATABASE_POOL_MAX ? Number(env.DATABASE_POOL_MAX) : undefined };
  return { dataDir: env.PGLITE_DIR || './data/pglite' };
}

export function messengerConfig(env = process.env) {
  return {
    tenantId: env.MESSENGER_TENANT_ID, appSecret: env.MESSENGER_APP_SECRET, verifyToken: env.MESSENGER_VERIFY_TOKEN,
    pageId: env.MESSENGER_PAGE_ID, pageToken: env.MESSENGER_PAGE_TOKEN, graphVersion: env.MESSENGER_GRAPH_VERSION,
    mode: env.MESSENGER_MODE || 'dry-run',
    // Facebook Login, so sellers can connect their own Pages.
    appId: env.MESSENGER_APP_ID, loginConfigId: env.MESSENGER_LOGIN_CONFIG_ID,
  };
}

export const isProduction = (env = process.env) => env.NODE_ENV === 'production';
