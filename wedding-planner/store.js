'use strict';
/**
 * Storage backends. Both expose:
 *   kind                      'postgres' | 'file'
 *   get()                     -> { rev, updatedAt, data }
 *   put(expectedRev, data)    -> { ok:true, rev, updatedAt } | { ok:false, conflict:true, rev }
 *   close()
 * `put` is a compare-and-set on `rev`, so two devices can never silently overwrite each other.
 */
const fs = require('fs');
const path = require('path');

const BACKUP_EVERY_MS = 5 * 60 * 1000;
const BACKUP_KEEP = 200;

/* ------------------------------ Postgres ------------------------------ */
function pgConfig(env) {
  const url = new URL(env.DATABASE_URL);
  url.searchParams.delete('sslmode'); // we decide TLS ourselves (see below)
  const host = url.hostname;
  const local = ['localhost', '127.0.0.1', '::1'].includes(host) || env.DATABASE_SSL === 'off';
  let ssl = false;
  if (!local) {
    const ca = (env.DATABASE_CA_CERT || '').replace(/\\n/g, '\n').trim();
    if (ca) ssl = { ca, rejectUnauthorized: true };           // verified TLS (DigitalOcean CA_CERT)
    else {
      console.warn('WARNING: DATABASE_CA_CERT not set – connecting with TLS but without verifying the server certificate.');
      ssl = { rejectUnauthorized: false };
    }
  }
  return { connectionString: url.toString(), ssl, max: 5, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000 };
}

async function createPgStore(env, seed) {
  const { Pool } = require('pg');
  const pool = new Pool(pgConfig(env));
  pool.on('error', e => console.error('Postgres pool error:', e.message));

  await pool.query(`CREATE TABLE IF NOT EXISTS planner_doc (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    rev INTEGER NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    data JSONB)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS planner_snapshots (
    id BIGSERIAL PRIMARY KEY,
    rev INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    data JSONB NOT NULL)`);
  const ins = await pool.query(
    'INSERT INTO planner_doc (id, rev, data) VALUES (1, $1, $2::jsonb) ON CONFLICT (id) DO NOTHING',
    [seed ? 1 : 0, seed ? JSON.stringify(seed) : null]);
  if (ins.rowCount) console.log(seed ? 'First run: seeded the database from the seed file' : 'First run: database is empty');

  const rowToDoc = r => ({ rev: r.rev, updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null, data: r.data });
  const get = async () => rowToDoc((await pool.query('SELECT rev, updated_at, data FROM planner_doc WHERE id = 1')).rows[0]);

  return {
    kind: 'postgres',
    get,
    async put(expectedRev, data) {
      try { // rolling safety copy of the *previous* version, at most one per 5 minutes
        await pool.query(
          `INSERT INTO planner_snapshots (rev, data)
           SELECT rev, data FROM planner_doc
            WHERE id = 1 AND data IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM planner_snapshots WHERE created_at > now() - interval '${BACKUP_EVERY_MS / 1000} seconds')`);
        await pool.query(
          `DELETE FROM planner_snapshots WHERE id NOT IN (SELECT id FROM planner_snapshots ORDER BY id DESC LIMIT ${BACKUP_KEEP})`);
      } catch (e) { console.error('Snapshot failed (continuing):', e.message); }
      const r = await pool.query(
        'UPDATE planner_doc SET rev = rev + 1, data = $2::jsonb, updated_at = now() WHERE id = 1 AND rev = $1 RETURNING rev, updated_at',
        [expectedRev, JSON.stringify(data)]);
      if (!r.rowCount) return { ok: false, conflict: true, rev: (await get()).rev };
      return { ok: true, rev: r.rows[0].rev, updatedAt: new Date(r.rows[0].updated_at).toISOString() };
    },
    close: () => pool.end(),
  };
}

/* -------------------------------- File -------------------------------- */
function writeAtomic(file, text) {
  const tmp = file + '.' + process.pid + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

function createFileStore(env, seed) {
  const dir = path.resolve(env.DATA_DIR || path.join(__dirname, 'data'));
  const file = path.join(dir, 'planner.json');
  const backups = path.join(dir, 'backups');
  fs.mkdirSync(backups, { recursive: true });
  let doc, lastBackup = 0;
  if (fs.existsSync(file)) { doc = JSON.parse(fs.readFileSync(file, 'utf8')); console.log(`Loaded ${file} (rev ${doc.rev})`); }
  else {
    doc = { rev: seed ? 1 : 0, updatedAt: seed ? new Date().toISOString() : null, data: seed || null };
    if (seed) writeAtomic(file, JSON.stringify(doc));
    console.log(seed ? `First run: seeded ${file}` : 'First run: empty');
  }
  return {
    kind: 'file',
    async get() { return doc; },
    async put(expectedRev, data) {
      if (expectedRev !== doc.rev) return { ok: false, conflict: true, rev: doc.rev };
      if (doc.data && Date.now() - lastBackup >= BACKUP_EVERY_MS) {
        lastBackup = Date.now();
        try {
          const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
          fs.copyFileSync(file, path.join(backups, `planner-${stamp}-rev${doc.rev}.json`));
          const fl = fs.readdirSync(backups).filter(f => f.endsWith('.json')).sort();
          fl.slice(0, Math.max(0, fl.length - BACKUP_KEEP)).forEach(f => fs.unlinkSync(path.join(backups, f)));
        } catch (e) { console.error('Backup failed:', e.message); }
      }
      doc = { rev: doc.rev + 1, updatedAt: new Date().toISOString(), data };
      writeAtomic(file, JSON.stringify(doc));
      return { ok: true, rev: doc.rev, updatedAt: doc.updatedAt };
    },
    async close() {},
  };
}

async function createStore(env = process.env) {
  const seedFile = path.resolve(env.SEED_FILE || path.join(__dirname, 'seed', 'lets_get_married.json'));
  const seed = fs.existsSync(seedFile) ? JSON.parse(fs.readFileSync(seedFile, 'utf8')) : null;
  return env.DATABASE_URL ? createPgStore(env, seed) : createFileStore(env, seed);
}

module.exports = { createStore, pgConfig };
