import { PrismaClient, RoleCode, VehicleStatus, VehicleType, Transmission, DriverStatus } from '@prisma/client';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';

try { process.loadEnvFile?.('.env'); } catch { /* .env optional */ }

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL || process.env.DIRECT_URL || '', max: 5 });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

interface LocationSeed {
  name: string;
  code: string;
  latitude: number;
  longitude: number;
}
interface VehicleSeed {
  plateNumber: string;
  brand: string;
  model: string;
  vehicleType: string;
  seatingCapacity: number;
  transmission: string | null;
  hubCode: string;
}
interface DriverSeed {
  name: string;
  email: string;
  phone: string;
  licenseNumber: string;
  hubCode: string;
}
interface OperationalData {
  locations: LocationSeed[];
  vehicles: VehicleSeed[];
  drivers: DriverSeed[];
}

function loadOperationalData(): OperationalData {
  const file = path.join(process.cwd(), 'prisma', 'operational-data.generated.json');
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw) as OperationalData;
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

  // ---------- Drivers (OMC operational drivers only) ----------
  const driverRole = await prisma.role.findUniqueOrThrow({ where: { code: RoleCode.DRIVER } });
  const driverPassword = process.env.SEED_DRIVER_PASSWORD || 'Demo1234';
  const driverPasswordHash = await bcrypt.hash(driverPassword, 10);

  for (const d of data.drivers) {
    const locId = locMap.get(d.hubCode);
    if (!locId) continue;

    const user = await prisma.user.upsert({
      where: { email: d.email },
      update: {
        name: d.name,
        phone: d.phone,
        isActive: true,
        roleId: driverRole.id,
      },
      create: {
        email: d.email,
        name: d.name,
        phone: d.phone,
        passwordHash: driverPasswordHash,
        roleId: driverRole.id,
        isActive: true,
      },
    });

    await prisma.driver.upsert({
      where: { userId: user.id },
      update: { homeLocationId: locId },
      create: {
        userId: user.id,
        licenseNumber: d.licenseNumber,
        homeLocationId: locId,
        status: DriverStatus.AVAILABLE,
      },
    });
  }

  console.log(`Drivers seeded successfully: ${data.drivers.length} OMC drivers`);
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
