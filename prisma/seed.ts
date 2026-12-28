import { PrismaClient, RoleCode, VehicleStatus, VehicleType, Transmission, DriverStatus } from '@prisma/client';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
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

if (!process.env.DATABASE_URL && !process.env.DIRECT_URL) {
  try { process.loadEnvFile?.('.env'); } catch { /* .env optional */ }
}

const connectionString = process.env.DATABASE_URL || process.env.DIRECT_URL || '';
const pool = new pg.Pool(buildSeedPoolConfig(connectionString, 5));
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

interface OperationalAccountInput {
  roleCode: RoleCode;
  email: string;
  name: string;
  phone: string;
  department: string | null;
}

async function upsertOperationalUser(
  account: OperationalAccountInput,
  roleId: string,
  passwordHash: string,
  shouldUpdatePassword: boolean
) {
  const email = account.email.trim().toLowerCase();
  if (isLegacyEmail(email)) {
    throw new Error(`Refusing to seed legacy/demo email: ${email}`);
  }

  return prisma.user.upsert({
    where: { email },
    update: {
      name: account.name,
      phone: account.phone,
      department: account.department,
      roleId,
      isActive: true,
      ...(shouldUpdatePassword ? { passwordHash } : {}),
    },
    create: {
      email,
      name: account.name,
      phone: account.phone,
      department: account.department,
      passwordHash,
      roleId,
      isActive: true,
    },
  });
}

async function main() {
  const data = loadOperationalData();

  const roles = [
    { code: RoleCode.ADMIN, name: 'Administrator' },
    { code: RoleCode.USER, name: 'User' },
    { code: RoleCode.DRIVER, name: 'Driver' },
  ];

  for (const role of roles) {
    await prisma.role.upsert({
      where: { code: role.code },
      update: { name: role.name },
      create: role,
    });
  }

  console.log('Roles seeded successfully');

  // ---------- Locations (canonical 4 hubs; `code` == name, not unique) ----------
  const locMap = new Map<string, string>();

  for (const loc of data.locations) {
    let existing = await prisma.location.findFirst({
      where: { name: loc.name },
    });
    if (!existing) {
      existing = await prisma.location.create({ data: loc });
    } else {
      await prisma.location.update({
        where: { id: existing.id },
        data: { code: loc.code, latitude: loc.latitude, longitude: loc.longitude },
      });
    }
    locMap.set(loc.code, existing.id);
  }

  console.log(`Locations seeded successfully: ${data.locations.length} hubs`);

  // ---------- Vehicles (real fleet from operational master Excel) ----------
  for (const v of data.vehicles) {
    const locId = locMap.get(v.hubCode);
    if (!locId) continue;

    const create = {
      plateNumber: v.plateNumber,
      brand: v.brand,
      model: v.model,
      vehicleType: v.vehicleType as VehicleType,
      seatingCapacity: v.seatingCapacity,
      transmission: v.transmission ? (v.transmission as Transmission) : null,
      homeLocationId: locId,
      currentLocationId: locId,
      status: VehicleStatus.AVAILABLE,
    };
    const { plateNumber: _plate, ...update } = create;

    await prisma.vehicle.upsert({
      where: { plateNumber: v.plateNumber },
      update,
      create,
    });
  }

  console.log(`Vehicles seeded successfully: ${data.vehicles.length} units`);

  // ---------- Operational Accounts (1 Admin + 82 Biro USER + 51 OMC Drivers = 134 accounts) ----------
  const [adminRole, userRole, driverRole] = await Promise.all([
    prisma.role.findUniqueOrThrow({ where: { code: RoleCode.ADMIN } }),
    prisma.role.findUniqueOrThrow({ where: { code: RoleCode.USER } }),
    prisma.role.findUniqueOrThrow({ where: { code: RoleCode.DRIVER } }),
  ]);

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
    bcrypt.hash(driverPassword, 10),
  ]);

  const adminEmail = process.env.SEED_ADMIN_EMAIL?.trim() || OPERATIONAL_ADMIN.email;
  await upsertOperationalUser(
    {
      roleCode: RoleCode.ADMIN,
      email: adminEmail,
      name: OPERATIONAL_ADMIN.name,
      phone: OPERATIONAL_ADMIN.phone,
      department: null,
    },
    adminRole.id,
    adminHash,
    forceReset || hasExplicitAdminPw
  );

  for (const pic of OPERATIONAL_DEPARTMENT_PICS) {
    await upsertOperationalUser(
      {
        roleCode: RoleCode.USER,
        email: pic.email,
        name: pic.name,
        phone: pic.phone,
        department: pic.department,
      },
      userRole.id,
      userHash,
      forceReset || hasExplicitUserPw
    );
  }

  for (const d of data.drivers) {
    const locId = locMap.get(d.hubCode);
    if (!locId) continue;

    const user = await upsertOperationalUser(
      {
        roleCode: RoleCode.DRIVER,
        email: d.email,
        name: d.name,
        phone: d.phone,
        department: null,
      },
      driverRole.id,
      driverHash,
      forceReset || hasExplicitDriverPw
    );

    await prisma.driver.upsert({
      where: { userId: user.id },
      update: { homeLocationId: locId, licenseNumber: d.licenseNumber },
      create: {
        userId: user.id,
        licenseNumber: d.licenseNumber,
        homeLocationId: locId,
        status: DriverStatus.AVAILABLE,
      },
    });
  }

  if (process.env.SEED_PURGE_LEGACY_DEMO === '1') {
    const purged = await cleanupLegacyAccounts(prisma);
    console.log(`Legacy accounts cleaned up: ${purged.length}`);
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
      console.log(`Note: ${legacyCount} legacy demo/old operational account(s) still exist. Pass SEED_PURGE_LEGACY_DEMO=1 to remove/deactivate them.`);
    }
  }

  console.log(
    `Accounts seeded: 1 Admin (${adminEmail}), ${OPERATIONAL_DEPARTMENT_PICS.length} Biro USER accounts, ${data.drivers.length} OMC drivers (total ${1 + OPERATIONAL_DEPARTMENT_PICS.length + data.drivers.length})`
  );
  console.log(
    `Password source -> Admin: ${hasExplicitAdminPw ? 'SEED_ADMIN_PASSWORD' : 'default'} | Biro USER: ${hasExplicitUserPw ? 'SEED_USER_PASSWORD' : 'default'} | Driver: ${hasExplicitDriverPw ? 'SEED_DRIVER_PASSWORD' : 'default'}`
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
