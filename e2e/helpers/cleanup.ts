import pg from 'pg';
import { getE2eConfig, readEnvFromFiles } from './env';
import { buildSeedPoolConfig } from '../../prisma/operational-accounts.mjs';

export interface CleanupSummary {
  bookingsDeleted: number;
  tripsDeleted: number;
  relocationsDeleted: number;
  dummyUsersDeleted: number;
  vehiclesRestored: number;
  driverReset: boolean;
}

export interface E2eTestFixture {
  bookingId: string;
  bookingNumber: string;
  tripIds: string[];
  vehicleId: string | null;
  hubId: string;
  hubName: string;
}

function getPool(): pg.Pool {
  const dbUrl = readEnvFromFiles('DATABASE_URL') || readEnvFromFiles('DIRECT_URL');
  if (!dbUrl) {
    throw new Error('DATABASE_URL is not configured for E2E cleanup helper');
  }
  return new pg.Pool(buildSeedPoolConfig(dbUrl, 2));
}

export async function withPg<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
    await pool.end();
  }
}

export async function cleanupE2eArtifacts(): Promise<CleanupSummary> {
  const cfg = getE2eConfig();
  const prefix = cfg.testPrefix;
  const likePattern = `%${prefix}%`;
  const protectedEmails = new Set([
    cfg.adminEmail.toLowerCase(),
    cfg.userEmail.toLowerCase(),
    cfg.driverEmail.toLowerCase(),
  ]);

  return withPg(async (client) => {
    await client.query('BEGIN');
    try {
      // 1. Identify E2E test bookings, trips, relocations, and dummy users (never touch operational accounts)
      const bookingRes = await client.query<{ id: string; vehicle_id: string | null }>(
        `SELECT id, vehicle_id FROM bookings
         WHERE pickup_location ILIKE $1
            OR destination ILIKE $1
            OR purpose ILIKE $1
            OR COALESCE(notes, '') ILIKE $1
            OR COALESCE(passenger_name, '') ILIKE $1`,
        [likePattern]
      );
      const bookingIds = bookingRes.rows.map((r) => r.id);

      const relocRes = await client.query<{ id: string; vehicle_id: string }>(
        `SELECT id, vehicle_id FROM vehicle_relocations
         WHERE COALESCE(notes, '') ILIKE $1`,
        [likePattern]
      );
      const relocIds = relocRes.rows.map((r) => r.id);

      const driverRowRes = await client.query<{ id: string; user_id: string }>(
        `SELECT d.id, d.user_id FROM drivers d
         JOIN users u ON u.id = d.user_id
         WHERE LOWER(u.email) = $1`,
        [cfg.driverEmail.toLowerCase()]
      );
      const e2eDriverId = driverRowRes.rows[0]?.id ?? null;

      const tripRes = await client.query<{ id: string; vehicle_id: string }>(
        `SELECT id, vehicle_id FROM trips
         WHERE (array_length($1::text[], 1) IS NOT NULL AND booking_id = ANY($1::text[]))
            OR ($2::text IS NOT NULL AND driver_id = $2::text AND status = 'ACTIVE')`,
        [bookingIds, e2eDriverId]
      );
      const tripIds = tripRes.rows.map((r) => r.id);

      const dummyUserRes = await client.query<{ id: string; email: string }>(
        `SELECT id, email FROM users
         WHERE (LOWER(email) LIKE $1 OR LOWER(name) LIKE $1)
           AND NOT (LOWER(email) = ANY($2::text[]))`,
        [likePattern.toLowerCase(), Array.from(protectedEmails)]
      );
      const dummyUserIds = dummyUserRes.rows.map((r) => r.id);

      const dummyDriverRes =
        dummyUserIds.length > 0
          ? await client.query<{ id: string }>(
              `SELECT id FROM drivers WHERE user_id = ANY($1::text[])`,
              [dummyUserIds]
            )
          : { rows: [] as Array<{ id: string }> };
      const dummyDriverIds = dummyDriverRes.rows.map((r) => r.id);

      // Track every vehicle touched by E2E records so we restore them cleanly
      const touchedVehicleIds = new Set<string>();
      for (const r of bookingRes.rows) if (r.vehicle_id) touchedVehicleIds.add(r.vehicle_id);
      for (const r of tripRes.rows) if (r.vehicle_id) touchedVehicleIds.add(r.vehicle_id);
      for (const r of relocRes.rows) if (r.vehicle_id) touchedVehicleIds.add(r.vehicle_id);

      if (e2eDriverId) {
        const curVeh = await client.query<{ current_vehicle_id: string | null }>(
          `SELECT current_vehicle_id FROM drivers WHERE id = $1`,
          [e2eDriverId]
        );
        if (curVeh.rows[0]?.current_vehicle_id) {
          touchedVehicleIds.add(curVeh.rows[0].current_vehicle_id);
        }
        const sessVeh = await client.query<{ vehicle_id: string | null }>(
          `SELECT vehicle_id FROM driver_sessions WHERE driver_id = $1 AND status = 'ACTIVE'`,
          [e2eDriverId]
        );
        for (const r of sessVeh.rows) if (r.vehicle_id) touchedVehicleIds.add(r.vehicle_id);
        const vehByDrv = await client.query<{ id: string }>(
          `SELECT id FROM vehicles WHERE current_driver_id = $1`,
          [e2eDriverId]
        );
        for (const r of vehByDrv.rows) touchedVehicleIds.add(r.id);
      }

      // 2. Delete dependent rows in strict FK order: evidence/chat -> call logs -> offers -> locations -> trips -> bookings -> relocations -> notifications -> idempotency -> audit -> dummy users
      if (bookingIds.length > 0 || tripIds.length > 0) {
        await client.query(
          `DELETE FROM fleet_chat_messages
           WHERE (array_length($1::text[], 1) IS NOT NULL AND booking_id = ANY($1::text[]))
              OR (array_length($2::text[], 1) IS NOT NULL AND trip_id = ANY($2::text[]))
              OR message ILIKE $3`,
          [bookingIds, tripIds, likePattern]
        );
        // fleet_call_logs may not exist in older local DBs; use savepoint so transaction stays healthy
        await client.query('SAVEPOINT sp_call_logs');
        try {
          await client.query(
            `DELETE FROM fleet_call_logs
             WHERE (array_length($1::text[], 1) IS NOT NULL AND booking_id = ANY($1::text[]))
                OR (array_length($2::text[], 1) IS NOT NULL AND trip_id = ANY($2::text[]))`,
            [bookingIds, tripIds]
          );
          await client.query('RELEASE SAVEPOINT sp_call_logs');
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT sp_call_logs');
        }
      } else {
        await client.query(`DELETE FROM fleet_chat_messages WHERE message ILIKE $1`, [likePattern]);
      }

      if (bookingIds.length > 0 || dummyDriverIds.length > 0) {
        await client.query(
          `DELETE FROM booking_offers
           WHERE (array_length($1::text[], 1) IS NOT NULL AND booking_id = ANY($1::text[]))
              OR (array_length($2::text[], 1) IS NOT NULL AND driver_id = ANY($2::text[]))`,
          [bookingIds, dummyDriverIds]
        );
      }

      if (tripIds.length > 0 || dummyDriverIds.length > 0) {
        await client.query(
          `DELETE FROM vehicle_locations
           WHERE (array_length($1::text[], 1) IS NOT NULL AND trip_id = ANY($1::text[]))
              OR (array_length($2::text[], 1) IS NOT NULL AND driver_id = ANY($2::text[]))`,
          [tripIds, dummyDriverIds]
        );
        await client.query(
          `DELETE FROM driver_locations
           WHERE (array_length($1::text[], 1) IS NOT NULL AND trip_id = ANY($1::text[]))
              OR (array_length($2::text[], 1) IS NOT NULL AND driver_id = ANY($2::text[]))`,
          [tripIds, dummyDriverIds]
        );
      }

      let tripsDeleted = 0;
      if (tripIds.length > 0) {
        const res = await client.query(`DELETE FROM trips WHERE id = ANY($1::text[])`, [tripIds]);
        tripsDeleted = res.rowCount ?? 0;
      }

      let bookingsDeleted = 0;
      if (bookingIds.length > 0) {
        const res = await client.query(`DELETE FROM bookings WHERE id = ANY($1::text[])`, [bookingIds]);
        bookingsDeleted = res.rowCount ?? 0;
      }

      let relocationsDeleted = 0;
      if (relocIds.length > 0) {
        const res = await client.query(`DELETE FROM vehicle_relocations WHERE id = ANY($1::text[])`, [relocIds]);
        relocationsDeleted = res.rowCount ?? 0;
      }

      const entityIds = [...bookingIds, ...tripIds, ...relocIds, ...dummyUserIds, ...dummyDriverIds];
      if (entityIds.length > 0) {
        await client.query(
          `DELETE FROM notifications
           WHERE title ILIKE $1 OR body ILIKE $1
              OR (data::text ILIKE $1)
              OR (array_length($2::text[], 1) IS NOT NULL AND user_id = ANY($2::text[]))`,
          [likePattern, dummyUserIds]
        );
        await client.query(
          `DELETE FROM audit_logs
           WHERE entity_id = ANY($1::text[]) OR COALESCE(new_value::text, '') ILIKE $2`,
          [entityIds, likePattern]
        );
      } else {
        await client.query(`DELETE FROM notifications WHERE title ILIKE $1 OR body ILIKE $1`, [likePattern]);
      }

      await client.query(
        `DELETE FROM idempotency_records WHERE LOWER(key) LIKE $1 OR LOWER(key) LIKE 'e2e-%'`,
        [likePattern.toLowerCase()]
      );

      // 3. Reset E2E test driver cleanly to OFFLINE with zero active sessions/assignments
      let driverReset = false;
      if (e2eDriverId) {
        await client.query(`DELETE FROM vehicle_locations WHERE driver_id = $1`, [e2eDriverId]);
        await client.query(`DELETE FROM booking_offers WHERE driver_id = $1 AND status = 'SENT'`, [e2eDriverId]);
        await client.query(
          `UPDATE driver_sessions SET status = 'ENDED', ended_at = NOW()
           WHERE driver_id = $1 AND status = 'ACTIVE'`,
          [e2eDriverId]
        );
        await client.query(
          `DELETE FROM vehicle_assignments
           WHERE driver_id = $1 AND reason ILIKE $2`,
          [e2eDriverId, likePattern]
        );
        await client.query(
          `UPDATE vehicle_assignments SET unassigned_at = NOW(), reason = 'E2E cleanup'
           WHERE driver_id = $1 AND unassigned_at IS NULL`,
          [e2eDriverId]
        );
        await client.query(
          `UPDATE drivers SET status = 'OFFLINE', current_vehicle_id = NULL, updated_at = NOW()
           WHERE id = $1`,
          [e2eDriverId]
        );
        driverReset = true;
      }

      // 4. Restore touched vehicles back to AVAILABLE when no real active bookings/trips exist
      let vehiclesRestored = 0;
      const vehArray = Array.from(touchedVehicleIds);
      if (vehArray.length > 0) {
        await client.query(
          `UPDATE vehicle_assignments SET unassigned_at = NOW(), reason = 'E2E cleanup'
           WHERE vehicle_id = ANY($1::text[]) AND unassigned_at IS NULL
             AND ($2::text IS NULL OR driver_id = $2::text OR reason ILIKE $3)`,
          [vehArray, e2eDriverId, likePattern]
        );
        await client.query(
          `UPDATE vehicle_locations SET movement = 'OFFLINE'
           WHERE vehicle_id = ANY($1::text[])`,
          [vehArray]
        );
        const vr = await client.query(
          `UPDATE vehicles v
           SET status = 'AVAILABLE', current_driver_id = NULL, updated_at = NOW()
           WHERE v.id = ANY($1::text[])
             AND NOT EXISTS (SELECT 1 FROM trips t WHERE t.vehicle_id = v.id AND t.status = 'ACTIVE')
             AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.vehicle_id = v.id AND b.status IN ('APPROVED','DRIVER_ASSIGNED','DRIVER_EN_ROUTE','ARRIVED','IN_PROGRESS'))`,
          [vehArray]
        );
        vehiclesRestored = vr.rowCount ?? 0;
      }

      // 5. Remove dummy users created strictly for deactivation/guard tests
      let dummyUsersDeleted = 0;
      if (dummyDriverIds.length > 0) {
        await client.query(`DELETE FROM driver_attendances WHERE driver_id = ANY($1::text[])`, [dummyDriverIds]);
        await client.query(`DELETE FROM driver_sessions WHERE driver_id = ANY($1::text[])`, [dummyDriverIds]);
        await client.query(`DELETE FROM vehicle_assignments WHERE driver_id = ANY($1::text[])`, [dummyDriverIds]);
        await client.query(`DELETE FROM drivers WHERE id = ANY($1::text[])`, [dummyDriverIds]);
      }
      if (dummyUserIds.length > 0) {
        await client.query(`DELETE FROM audit_logs WHERE actor_user_id = ANY($1::text[])`, [dummyUserIds]);
        const ur = await client.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [dummyUserIds]);
        dummyUsersDeleted = ur.rowCount ?? 0;
      }

      // 6. Reset yearly_sequences rows cleanly if the corresponding table exists and has zero rows for that year
      await client.query('SAVEPOINT sp_yearly_sequences');
      try {
        await client.query(
          `DELETE FROM yearly_sequences ys
           WHERE (ys.key = 'BK' AND NOT EXISTS (
             SELECT 1 FROM bookings b
             WHERE split_part(b.booking_number, '-', 1) = 'BK'
               AND split_part(b.booking_number, '-', 2) ~ '^[0-9]{4}$'
               AND split_part(b.booking_number, '-', 2)::int = ys.year
           )) OR (ys.key = 'REL' AND NOT EXISTS (
             SELECT 1 FROM vehicle_relocations r
             WHERE split_part(r.relocation_code, '-', 1) = 'REL'
               AND split_part(r.relocation_code, '-', 2) ~ '^[0-9]{4}$'
               AND split_part(r.relocation_code, '-', 2)::int = ys.year
           ))`
        );
        await client.query('RELEASE SAVEPOINT sp_yearly_sequences');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_yearly_sequences');
      }

      await client.query('COMMIT');
      return {
        bookingsDeleted,
        tripsDeleted,
        relocationsDeleted,
        dummyUsersDeleted,
        vehiclesRestored,
        driverReset,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  });
}

export async function getRemainingE2eCount(): Promise<{
  bookings: number;
  trips: number;
  relocations: number;
  dummyUsers: number;
  driverStatus: string | null;
  activeDriverSessions: number;
  activeDriverTrips: number;
}> {
  const cfg = getE2eConfig();
  const likePattern = `%${cfg.testPrefix}%`;
  const protectedEmails = [
    cfg.adminEmail.toLowerCase(),
    cfg.userEmail.toLowerCase(),
    cfg.driverEmail.toLowerCase(),
  ];

  return withPg(async (client) => {
    const { rows } = await client.query<{
      bookings: number;
      trips: number;
      relocations: number;
      dummy_users: number;
      driver_status: string | null;
      active_sessions: number;
      active_trips: number;
    }>(
      `SELECT
        (SELECT count(*)::int FROM bookings WHERE pickup_location ILIKE $1 OR destination ILIKE $1 OR purpose ILIKE $1 OR COALESCE(notes,'') ILIKE $1) AS bookings,
        (SELECT count(*)::int FROM trips t LEFT JOIN bookings b ON b.id = t.booking_id WHERE b.purpose ILIKE $1 OR b.pickup_location ILIKE $1) AS trips,
        (SELECT count(*)::int FROM vehicle_relocations WHERE COALESCE(notes,'') ILIKE $1) AS relocations,
        (SELECT count(*)::int FROM users WHERE (LOWER(email) LIKE $2 OR LOWER(name) LIKE $2) AND NOT (LOWER(email) = ANY($3::text[]))) AS dummy_users,
        (SELECT d.status::text FROM drivers d JOIN users u ON u.id = d.user_id WHERE LOWER(u.email) = $4) AS driver_status,
        (SELECT count(*)::int FROM driver_sessions ds JOIN drivers d ON d.id = ds.driver_id JOIN users u ON u.id = d.user_id WHERE LOWER(u.email) = $4 AND ds.status = 'ACTIVE') AS active_sessions,
        (SELECT count(*)::int FROM trips t JOIN drivers d ON d.id = t.driver_id JOIN users u ON u.id = d.user_id WHERE LOWER(u.email) = $4 AND t.status = 'ACTIVE') AS active_trips`,
      [likePattern, likePattern.toLowerCase(), protectedEmails, cfg.driverEmail.toLowerCase()]
    );
    const r = rows[0];
    return {
      bookings: r.bookings,
      trips: r.trips,
      relocations: r.relocations,
      dummyUsers: r.dummy_users,
      driverStatus: r.driver_status,
      activeDriverSessions: r.active_sessions,
      activeDriverTrips: r.active_trips,
    };
  });
}
