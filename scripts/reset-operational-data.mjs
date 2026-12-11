/**
 * reset-operational-data.mjs
 *
 * Resets all operational/fleet data (vehicles, drivers, bookings, trips,
 * relocations, attendance, sessions, locations, notifications, chat, audit logs) while
 * PRESERVING user/employee accounts (ADMIN + USER roles) and roles.
 *
 * DRIVER-role accounts are fleet data and are removed; they are recreated by
 * `prisma/seed.ts` (via `prisma db seed`).
 *
 * Usage:
 *   node scripts/reset-operational-data.mjs            # dry-run: print counts only
 *   node scripts/reset-operational-data.mjs --yes      # execute reset
 */
import pg from 'pg';

try { process.loadEnvFile?.('.env'); } catch { /* .env optional */ }

const EXECUTE = process.argv.includes('--yes');

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || process.env.DIRECT_URL || '',
  max: 3,
});

const TABLES = [
  'fleet_chat_messages',
  'booking_offers',
  'vehicle_locations',
  'driver_locations',
  'driver_sessions',
  'vehicle_assignments',
  'vehicle_relocations',
  'driver_attendances',
  'trips',
  'bookings',
  'notifications',
  'audit_logs',
  'vehicles',
  'drivers',
  'locations',
];

async function counts(client) {
  const out = {};
  for (const t of TABLES) {
    const r = await client.query(`SELECT count(*)::int AS c FROM "${t}"`);
    out[t] = r.rows[0].c;
  }
  const users = await client.query(
    `SELECT r.code, count(*)::int AS c FROM users u JOIN roles r ON r.id = u.role_id GROUP BY r.code ORDER BY r.code`
  );
  out.users_by_role = users.rows;
  return out;
}

async function main() {
  const client = await pool.connect();
  try {
    const before = await counts(client);

    if (!EXECUTE) {
      console.log('[dry-run] counts BEFORE:');
      console.log(JSON.stringify(before, null, 2));
      console.log('\nRun with --yes to execute the reset (deletes operational data, keeps ADMIN/USER users).');
      return;
    }

    await client.query('BEGIN');
    try {
      // Operational tables (dependency-first) — delete all rows.
      for (const t of [
        'fleet_chat_messages',
        'audit_logs',
        'booking_offers',
        'vehicle_locations',
        'driver_locations',
        'driver_sessions',
        'vehicle_assignments',
        'vehicle_relocations',
        'driver_attendances',
        'trips',
        'bookings',
        'notifications',
        'vehicles',
        'drivers',
        'locations',
      ]) {
        await client.query(`DELETE FROM "${t}"`);
      }
      // Remove DRIVER-role accounts (fleet data). Keep ADMIN + USER (karyawan).
      await client.query(
        `DELETE FROM users WHERE role_id IN (SELECT id FROM roles WHERE code::text = 'DRIVER')`
      );

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    }

    const after = await counts(client);
    console.log('Reset complete.');
    console.log('counts BEFORE:', JSON.stringify(before));
    console.log('counts AFTER :', JSON.stringify(after));
    console.log('Preserved users (ADMIN + USER):', JSON.stringify(after.users_by_role));
    console.log('Next: run `npx prisma db seed` to load the real fleet data.');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error('ERROR:', e.message);
  process.exitCode = 1;
});