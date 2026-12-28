/**
 * PRODUCTION OPERATIONAL SEED (IDEMPOTENT)
 *
 * Seeds:
 * 1. Core roles (ADMIN, USER, DRIVER) via upsert
 * 2. Canonical 4 KCIC hub locations if the locations table is empty
 * 3. Canonical 81 operational vehicles across KCIC hubs if the vehicles table is empty
 * 4. Official KCIC accounts:
 *    - 1 Admin (`admin.ops@kcic.co.id`)
 *    - 82 Biro USER accounts (`biro.<slug>@kcic.co.id`, 1 per official KCIC Biro)
 *    - 51 OMC Drivers (`driver.<hub>.<no>@kcic.co.id`)
 *    Default password falls back to `DEFAULT_OPERATIONAL_PASSWORD` (`kcic123`).
 *    Preserves existing passwords on re-runs unless `SEED_FORCE_PASSWORD_RESET=1`
 *    or explicit `SEED_ADMIN_PASSWORD` / `SEED_USER_PASSWORD` / `SEED_DRIVER_PASSWORD` env vars are passed.
 * 5. Optionally cleans up/deactivates legacy `@demo.test`, `@integration.test`, `@test.com`,
 *    and retired operational accounts (including old 9-dept `pic.*@kcic.co.id`)
 *    when `SEED_PURGE_LEGACY_DEMO=1`.
 */
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, RoleCode, VehicleStatus, VehicleType, Transmission, DriverStatus } from '@prisma/client';
import {
  OPERATIONAL_ADMIN,
  OPERATIONAL_DEPARTMENT_PICS,
  LEGACY_DEMO_DOMAINS,
  LEGACY_OPERATIONAL_EMAILS,
  loadOperationalData,
  resolveOperationalPassword,
  isLegacyEmail,
  cleanupLegacyAccounts,
  buildSeedPoolConfig,
} from './operational-accounts.mjs';

if (!process.env.DATABASE_URL && !process.env.DIRECT_URL && !process.env.POSTGRES_PRISMA_URL) {
  try {
    process.loadEnvFile?.('.env');
  } catch {
    /* .env optional */
  }
}

const connectionString =
  process.env.DATABASE_URL ||
  process.env.DIRECT_URL ||
  process.env.POSTGRES_PRISMA_URL ||
  process.env.POSTGRES_URL ||
  '';

if (!connectionString) {
  console.error('Error: DATABASE_URL (or DIRECT_URL) environment variable is required.');
  process.exit(1);
}

const pool = new pg.Pool(buildSeedPoolConfig(connectionString, 3));
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function seedRoles(): Promise<Record<RoleCode, string>> {
  const specs = [
    { code: RoleCode.ADMIN, name: 'Administrator' },
    { code: RoleCode.USER, name: 'User' },
    { code: RoleCode.DRIVER, name: 'Driver' },
  ];

  const roleIds = {} as Record<RoleCode, string>;
  for (const r of specs) {
    const record = await prisma.role.upsert({
      where: { code: r.code },
      update: { name: r.name },
      create: r,
    });
    roleIds[r.code] = record.id;
  }
  return roleIds;
}

async function seedLocationsIfEmpty(): Promise<Map<string, string>> {
  const data = loadOperationalData();
  const existingCount = await prisma.location.count();
  if (existingCount === 0) {
    for (const loc of data.locations) {
      await prisma.location.create({ data: loc });
    }
    console.log(`[seed-prod] Locations seeded: ${data.locations.length} KCIC hubs`);
  } else {
    console.log(`[seed-prod] Locations preserved: ${existingCount} existing records`);
  }

  const allLocations = await prisma.location.findMany({
    where: { isActive: true },
    select: { id: true, code: true, name: true },
  });
  const locMap = new Map<string, string>();
  for (const l of allLocations) {
    locMap.set(l.code, l.id);
    locMap.set(l.name, l.id);
  }
  return locMap;
}

async function seedStarterVehiclesIfEmpty(locMap: Map<string, string>): Promise<void> {
  const existingCount = await prisma.vehicle.count();
  if (existingCount > 0) {
    console.log(`[seed-prod] Vehicles preserved: ${existingCount} existing records`);
    return;
  }

  const data = loadOperationalData();
  let created = 0;
  const fallbackLocId = locMap.values().next().value as string | undefined;
  for (const v of data.vehicles) {
    const locId = locMap.get(v.hubCode) ?? fallbackLocId;
    if (!locId) continue;

    await prisma.vehicle.upsert({
      where: { plateNumber: v.plateNumber },
      update: {},
      create: {
        plateNumber: v.plateNumber,
        brand: v.brand,
        model: v.model,
        vehicleType: v.vehicleType as VehicleType,
        seatingCapacity: v.seatingCapacity,
        transmission: v.transmission ? (v.transmission as Transmission) : null,
        homeLocationId: locId,
        currentLocationId: locId,
        status: VehicleStatus.AVAILABLE,
      },
    });
    created++;
  }
  console.log(`[seed-prod] Operational vehicles seeded: ${created} units`);
}

interface OperationalAccountSpec {
  roleCode: RoleCode;
  email: string;
  name: string;
  phone: string;
  department: string | null;
}

async function upsertOperationalAccount(
  spec: OperationalAccountSpec,
  roleId: string,
  resolvedPassword: string,
  passwordHash: string,
  forceReset: boolean,
  hasExplicitPassword: boolean
): Promise<{ id: string; role: RoleCode; email: string; status: 'CREATED' | 'PASSWORD_UPDATED' | 'EXISTING_PRESERVED'; initialPassword?: string }> {
  const normalizedEmail = spec.email.trim().toLowerCase();
  if (isLegacyEmail(normalizedEmail)) {
    throw new Error(`Refusing to seed legacy/demo account in production: ${normalizedEmail}`);
  }

  const existing = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: { id: true },
  });

  const shouldSetPassword = !existing || forceReset || hasExplicitPassword;

  const user = await prisma.user.upsert({
    where: { email: normalizedEmail },
    update: {
      name: spec.name,
      phone: spec.phone,
      department: spec.department,
      roleId,
      isActive: true,
      ...(shouldSetPassword ? { passwordHash } : {}),
    },
    create: {
      email: normalizedEmail,
      name: spec.name,
      phone: spec.phone,
      department: spec.department,
      roleId,
      passwordHash,
      isActive: true,
    },
  });

  if (!existing) {
    return { id: user.id, role: spec.roleCode, email: normalizedEmail, status: 'CREATED', initialPassword: resolvedPassword };
  }
  if (shouldSetPassword) {
    return { id: user.id, role: spec.roleCode, email: normalizedEmail, status: 'PASSWORD_UPDATED', initialPassword: resolvedPassword };
  }
  return { id: user.id, role: spec.roleCode, email: normalizedEmail, status: 'EXISTING_PRESERVED' };
}

async function main() {
  const roleIds = await seedRoles();
  const locMap = await seedLocationsIfEmpty();
  await seedStarterVehiclesIfEmpty(locMap);
  const data = loadOperationalData();

  const forceReset = process.env.SEED_FORCE_PASSWORD_RESET === '1';
  const hasExplicitAdminPw = Boolean(process.env.SEED_ADMIN_PASSWORD?.trim());
  const hasExplicitUserPw = Boolean(process.env.SEED_USER_PASSWORD?.trim());
  const hasExplicitDriverPw = Boolean(process.env.SEED_DRIVER_PASSWORD?.trim());

  const adminPassword = resolveOperationalPassword(process.env.SEED_ADMIN_PASSWORD, 'SEED_ADMIN_PASSWORD');
  const userPassword = resolveOperationalPassword(process.env.SEED_USER_PASSWORD, 'SEED_USER_PASSWORD');
  const driverPassword = resolveOperationalPassword(process.env.SEED_DRIVER_PASSWORD, 'SEED_DRIVER_PASSWORD');

  const [adminHash, userHash, driverHash] = await Promise.all([
    bcrypt.hash(adminPassword, 12),
    bcrypt.hash(userPassword, 12),
    bcrypt.hash(driverPassword, 12),
  ]);

  const adminEmail = process.env.SEED_ADMIN_EMAIL?.trim() || OPERATIONAL_ADMIN.email;
  const adminResult = await upsertOperationalAccount(
    {
      roleCode: RoleCode.ADMIN,
      email: adminEmail,
      name: OPERATIONAL_ADMIN.name,
      phone: OPERATIONAL_ADMIN.phone,
      department: null,
    },
    roleIds[RoleCode.ADMIN],
    adminPassword,
    adminHash,
    forceReset,
    hasExplicitAdminPw
  );

  const picResults = [];
  for (const pic of OPERATIONAL_DEPARTMENT_PICS) {
    picResults.push(
      await upsertOperationalAccount(
        {
          roleCode: RoleCode.USER,
          email: pic.email,
          name: pic.name,
          phone: pic.phone,
          department: pic.department,
        },
        roleIds[RoleCode.USER],
        userPassword,
        userHash,
        forceReset,
        hasExplicitUserPw
      )
    );
  }

  const driverResults = [];
  const fallbackLocId = locMap.values().next().value as string | undefined;
  for (const d of data.drivers) {
    const locId = locMap.get(d.hubCode) ?? fallbackLocId;
    if (!locId) continue;

    const res = await upsertOperationalAccount(
      {
        roleCode: RoleCode.DRIVER,
        email: d.email,
        name: d.name,
        phone: d.phone,
        department: null,
      },
      roleIds[RoleCode.DRIVER],
      driverPassword,
      driverHash,
      forceReset,
      hasExplicitDriverPw
    );

    await prisma.driver.upsert({
      where: { userId: res.id },
      update: { homeLocationId: locId, licenseNumber: d.licenseNumber },
      create: {
        userId: res.id,
        licenseNumber: d.licenseNumber,
        homeLocationId: locId,
        status: DriverStatus.AVAILABLE,
      },
    });
    driverResults.push(res);
  }

  if (process.env.SEED_PURGE_LEGACY_DEMO === '1') {
    const purged = await cleanupLegacyAccounts(prisma);
    console.log(`\n[seed-prod] Legacy demo/old operational cleanup: ${purged.length} account(s) processed`);
    for (const item of purged) {
      console.log(`  - ${item.email} -> ${item.action}`);
    }
  } else {
    const legacyCount = await prisma.user.count({
      where: {
        OR: [
          ...LEGACY_DEMO_DOMAINS.map((domain) => ({ email: { endsWith: domain } })),
          ...LEGACY_OPERATIONAL_EMAILS.map((email) => ({ email })),
        ],
      },
    });
    if (legacyCount > 0) {
      console.log(`\n[seed-prod] Notice: ${legacyCount} legacy demo/old operational account(s) exist. Set SEED_PURGE_LEGACY_DEMO=1 to remove/deactivate them.`);
    }
  }

  const countByStatus = (items: Array<{ status: string }>) => ({
    created: items.filter((i) => i.status === 'CREATED').length,
    updated: items.filter((i) => i.status === 'PASSWORD_UPDATED').length,
    preserved: items.filter((i) => i.status === 'EXISTING_PRESERVED').length,
  });

  const picCounts = countByStatus(picResults);
  const driverCounts = countByStatus(driverResults);

  console.log('\n[seed-prod] Operational account summary:');
  console.log(
    `  - [ADMIN] ${adminResult.email} | status=${adminResult.status} | passwordSource=${hasExplicitAdminPw ? 'env' : 'default'}`
  );
  console.log(
    `  - [USER / Biro x${picResults.length}] created=${picCounts.created}, passwordUpdated=${picCounts.updated}, preserved=${picCounts.preserved} | passwordSource=${hasExplicitUserPw ? 'env' : 'default'}`
  );
  console.log(
    `  - [DRIVER / OMC x${driverResults.length}] created=${driverCounts.created}, passwordUpdated=${driverCounts.updated}, preserved=${driverCounts.preserved} | passwordSource=${hasExplicitDriverPw ? 'env' : 'default'}`
  );
  console.log(`[seed-prod] Total accounts managed: ${1 + picResults.length + driverResults.length}.`);
  console.log('[seed-prod] Done.');
}

main()
  .catch((err) => {
    console.error('[seed-prod] Failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
