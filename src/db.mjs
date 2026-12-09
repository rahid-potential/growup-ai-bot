/**
 * Postgres access for GrowUp AI.
 *
 * - With DATABASE_URL (e.g. Supabase): uses the `pg` connection pool.
 * - Without it: uses PGlite, a real Postgres engine embedded in Node (a folder on disk,
 *   or in memory for tests). Same SQL either way.
 *
 * SQL is written with `?` placeholders (converted to $1, $2, ...). Inside `transaction(fn)`
 * every query made by `fn` - including in nested helper calls - runs on the transaction's
 * connection, tracked with AsyncLocalStorage.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const SCHEMA = 'growup';

const numbered = sql => { let n = 0; return sql.replace(/\?/g, () => `$${++n}`); };

async function openPostgres(url, { caCert, poolMax } = {}) {
  const { default: pg } = await import('pg');
  pg.types.setTypeParser(20, value => Number(value)); // BIGINT (ms timestamps, COUNT) as numbers.
  const parsed = new URL(url);
  if (parsed.port === '6543') {
    throw new Error('DATABASE_URL uses the Supabase transaction pooler (port 6543). Use the Session pooler string (port 5432).');
  }
  // TLS is configured here, not by ?sslmode= in the URL (pg treats sslmode=require as verify-full).
  parsed.searchParams.delete('sslmode');
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname);
  const ssl = local ? false : caCert ? { ca: caCert, rejectUnauthorized: true } : { rejectUnauthorized: false };
  const max = Number.isSafeInteger(poolMax) && poolMax > 0 && poolMax <= 50 ? poolMax : 5;
  const pool = new pg.Pool({ connectionString: parsed.toString(), ssl, max, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
  pool.on('error', () => { /* A dropped idle connection is replaced on the next query. */ });
  // Each new server session is pointed at the app schema once, before its first query.
  const prepared = new WeakSet();
  async function acquire() {
    const client = await pool.connect();
    if (!prepared.has(client)) {
      try { await client.query(`SET search_path TO ${SCHEMA}`); }
      catch (error) { client.release(error); throw error; }
      prepared.add(client);
    }
    return client;
  }
  const wrap = client => ({
    query: (sql, params) => client.query(sql, params).then(r => ({ rows: r.rows, count: r.rowCount ?? 0 })),
    exec: async sql => { await client.query(sql); },
  });
  async function once(fn) {
    const client = await acquire();
    try { return await fn(wrap(client)); } finally { client.release(); }
  }
  return {
    kind: 'postgres',
    query: (sql, params) => once(c => c.query(sql, params)),
    exec: sql => once(c => c.exec(sql)),
    async transaction(fn) {
      const client = await acquire();
      let broken = null;
      try {
        await client.query('BEGIN');
        const value = await fn(wrap(client));
        await client.query('COMMIT');
        return value;
      } catch (error) {
        await client.query('ROLLBACK').catch(rollbackError => { broken = rollbackError; });
        throw error;
      } finally { client.release(broken ?? undefined); }
    },
    close: () => pool.end(),
  };
}

// Creating a Postgres cluster in WebAssembly takes seconds; in-memory databases (tests, demos)
// start from a cached snapshot of an empty one instead (~0.5 s).
let emptySnapshot = null;
async function openPglite(dataDir) {
  const { PGlite } = await import('@electric-sql/pglite');
  let db;
  if (dataDir) db = await PGlite.create(dataDir);
  else {
    emptySnapshot ??= (async () => {
      const seed = await PGlite.create();
      try { return await seed.dumpDataDir('none'); } finally { await seed.close(); }
    })();
    db = await PGlite.create({ loadDataDir: await emptySnapshot });
  }
  const wrap = target => ({
    query: (sql, params) => target.query(sql, params).then(r => ({ rows: r.rows, count: r.affectedRows ?? 0 })),
    exec: async sql => { await target.exec(sql); },
  });
  return {
    kind: 'pglite',
    ...wrap(db),
    transaction: fn => db.transaction(tx => fn(wrap(tx))),
    close: () => db.close(),
  };
}

/**
 * @param {{url?: string, dataDir?: string, caCert?: string}} options
 *   url: Postgres connection string (Supabase). dataDir: PGlite folder; omit both for in-memory.
 */
export async function openDatabase({ url, dataDir, caCert, poolMax } = {}) {
  const driver = url ? await openPostgres(url, { caCert, poolMax }) : await openPglite(dataDir);
  if (driver.kind === 'pglite') await driver.exec(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}; SET search_path TO ${SCHEMA};`);
  const scope = new AsyncLocalStorage();
  const run = (sql, params = []) => (scope.getStore() ?? driver).query(numbered(sql), params);
  return {
    kind: driver.kind,
    schema: SCHEMA,
    /** Rows of a query. */
    all: async (sql, params) => (await run(sql, params)).rows,
    /** First row or null. */
    one: async (sql, params) => (await run(sql, params)).rows[0] ?? null,
    /** Number of rows changed. */
    run: async (sql, params) => (await run(sql, params)).count,
    /** Multi-statement SQL without parameters (schema setup). */
    exec: sql => (scope.getStore() ?? driver).exec(sql),
    /** Runs fn in one transaction; nested calls join the outer transaction. */
    transaction(fn) {
      if (scope.getStore()) return fn();
      return driver.transaction(tx => scope.run(tx, fn));
    },
    /** Serialises transactions that use the same key (held until commit/rollback). */
    lock: key => run('SELECT pg_advisory_xact_lock(hashtext(?))', [String(key)]),
    inTransaction: () => Boolean(scope.getStore()),
    close: () => driver.close(),
  };
}
