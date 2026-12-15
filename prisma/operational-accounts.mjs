import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const OPERATIONAL_ADMIN = {
  roleCode: 'ADMIN',
  email: 'admin.ops@kcic.co.id',
  name: 'Admin Operasional KCIC',
  phone: '081110000001',
  department: null,
};

/**
 * Canonical 1-per-department PIC accounts aligned with `KCIC_DEPARTMENTS` in `src/lib/departments.ts`.
 */
export const OPERATIONAL_DEPARTMENT_PICS = [
  {
    roleCode: 'USER',
    email: 'pic.hc@kcic.co.id',
    name: 'PIC Human Capital',
    department: 'Human Capital',
    phone: '081110000002',
  },
  {
    roleCode: 'USER',
    email: 'pic.finance@kcic.co.id',
    name: 'PIC Finance & Accounting',
    department: 'Finance & Accounting',
    phone: '081110000003',
  },
  {
    roleCode: 'USER',
    email: 'pic.it@kcic.co.id',
    name: 'PIC IT & Digital',
    department: 'IT & Digital',
    phone: '081110000004',
  },
  {
    roleCode: 'USER',
    email: 'pic.om@kcic.co.id',
    name: 'PIC Operation & Maintenance',
    department: 'Operation & Maintenance',
    phone: '081110000005',
  },
  {
    roleCode: 'USER',
    email: 'pic.ga@kcic.co.id',
    name: 'PIC General Affair',
    department: 'General Affair',
    phone: '081110000006',
  },
  {
    roleCode: 'USER',
    email: 'pic.commercial@kcic.co.id',
    name: 'PIC Commercial',
    department: 'Commercial',
    phone: '081110000007',
  },
  {
    roleCode: 'USER',
    email: 'pic.corsec@kcic.co.id',
    name: 'PIC Corporate Secretary',
    department: 'Corporate Secretary',
    phone: '081110000008',
  },
  {
    roleCode: 'USER',
    email: 'pic.procurement@kcic.co.id',
    name: 'PIC Procurement & Legal',
    department: 'Procurement & Legal',
    phone: '081110000009',
  },
  {
    roleCode: 'USER',
    email: 'pic.hse@kcic.co.id',
    name: 'PIC Safety, Security & Quality',
    department: 'Safety, Security & Quality',
    phone: '081110000010',
  },
];

export const LEGACY_DEMO_DOMAINS = ['@demo.test', '@integration.test', '@test.com'];
export const LEGACY_OPERATIONAL_EMAILS = ['operasional@kcic.co.id'];

export function loadOperationalData(baseDir = process.cwd()) {
  const file = path.join(baseDir, 'prisma', 'operational-data.generated.json');
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw);
}

export function generateStrongPassword(length = 20) {
  const effectiveLength = Math.max(12, length);
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#%*-_=+';
  const all = upper + lower + digits + symbols;

  const pick = (charset) => charset[crypto.randomInt(0, charset.length)];

  for (let attempt = 0; attempt < 25; attempt++) {
    const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
    while (chars.length < effectiveLength) {
      chars.push(pick(all));
    }
    for (let i = chars.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    const candidate = chars.join('');
    if (!candidate.toLowerCase().includes('demo')) {
      return candidate;
    }
  }

  throw new Error('Failed to generate non-demo strong password');
}

export function validateOperationalPassword(password, label = 'Password') {
  if (typeof password !== 'string' || password.trim().length < 12) {
    throw new Error(`${label} minimal 12 karakter.`);
  }
  const trimmed = password.trim();
  if (trimmed.toLowerCase().includes('demo')) {
    throw new Error(`${label} tidak boleh mengandung kata "demo".`);
  }
  const hasUpper = /[A-Z]/.test(trimmed);
  const hasLower = /[a-z]/.test(trimmed);
  const hasDigit = /[0-9]/.test(trimmed);
  if (!hasUpper || !hasLower || !hasDigit) {
    throw new Error(`${label} harus memuat huruf besar, huruf kecil, dan angka.`);
  }
  return trimmed;
}

export function resolveOperationalPassword(rawEnvValue, envName) {
  if (rawEnvValue && rawEnvValue.trim().length > 0) {
    return validateOperationalPassword(rawEnvValue, envName);
  }
  return generateStrongPassword(20);
}

export function isLegacyEmail(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return false;
  if (LEGACY_OPERATIONAL_EMAILS.includes(normalized)) return true;
  return LEGACY_DEMO_DOMAINS.some((domain) => normalized.endsWith(domain));
}

/**
 * Safely deletes unreferenced legacy demo/integration accounts, or deactivates
 * & scrubs them when foreign-key audit/booking/trip rows exist so DB integrity is kept.
 */
export async function cleanupLegacyAccounts(prisma) {
  const candidates = await prisma.user.findMany({
    where: {
      OR: [
        ...LEGACY_DEMO_DOMAINS.map((domain) => ({ email: { endsWith: domain } })),
        ...LEGACY_OPERATIONAL_EMAILS.map((email) => ({ email })),
      ],
    },
    select: {
      id: true,
      email: true,
      driver: { select: { id: true } },
      _count: {
        select: {
          bookings: true,
          notifications: true,
          auditLogs: true,
          relocations: true,
          recordedAttendances: true,
        },
      },
    },
  });

  const summary = [];
  for (const user of candidates) {
    let hasDriverRefs = false;
    if (user.driver?.id) {
      const [tripsCount, assignCount, attendCount, bookingCount, relocCount] = await Promise.all([
        prisma.trip.count({ where: { driverId: user.driver.id } }),
        prisma.vehicleAssignment.count({ where: { driverId: user.driver.id } }),
        prisma.driverAttendance.count({ where: { driverId: user.driver.id } }),
        prisma.booking.count({ where: { driverId: user.driver.id } }),
        prisma.vehicleRelocation.count({ where: { driverId: user.driver.id } }),
      ]);
      hasDriverRefs =
        tripsCount > 0 || assignCount > 0 || attendCount > 0 || bookingCount > 0 || relocCount > 0;
    }

    const chatCount = await prisma.fleetChatMessage.count({
      where: { OR: [{ senderId: user.id }, { receiverId: user.id }] },
    });

    const totalUserRefs =
      user._count.bookings +
      user._count.notifications +
      user._count.auditLogs +
      user._count.relocations +
      user._count.recordedAttendances +
      chatCount;

    if (totalUserRefs === 0 && !hasDriverRefs) {
      if (user.driver?.id) {
        await prisma.vehicle.updateMany({
          where: { currentDriverId: user.driver.id },
          data: { currentDriverId: null },
        });
        await prisma.driverSession.deleteMany({ where: { driverId: user.driver.id } });
        await prisma.bookingOffer.deleteMany({ where: { driverId: user.driver.id } });
        await prisma.vehicleLocation.deleteMany({ where: { driverId: user.driver.id } });
        await prisma.driverLocation.deleteMany({ where: { driverId: user.driver.id } });
        await prisma.driver.delete({ where: { id: user.driver.id } });
      }
      await prisma.user.delete({ where: { id: user.id } });
      summary.push({ email: user.email, action: 'DELETED' });
    } else {
      const scrambledHash = `!LOCKED!_${crypto.randomBytes(24).toString('hex')}`;
      await prisma.user.update({
        where: { id: user.id },
        data: {
          isActive: false,
          department: null,
          passwordHash: scrambledHash,
        },
      });
      if (user.driver?.id) {
        await prisma.driver.update({
          where: { id: user.driver.id },
          data: { status: 'OFFLINE', currentVehicleId: null },
        });
      }
      summary.push({ email: user.email, action: 'DEACTIVATED_WITH_HISTORY' });
    }
  }

  return summary;
}

/**
 * Builds a `pg.Pool` config suitable for both local Postgres and remote Supabase/Postgres
 * (Direct or Pooler). Strips `sslmode` query overrides so `rejectUnauthorized: false`
 * applies reliably without self-signed chain rejections on Windows/Node.js.
 */
export function buildSeedPoolConfig(rawConnectionString, max = 5) {
  const trimmed = String(rawConnectionString || '').trim();
  const isLocalHost = !trimmed || /localhost|127\.0\.0\.1/i.test(trimmed);
  if (isLocalHost) {
    return { connectionString: trimmed, max };
  }

  let normalized = trimmed;
  try {
    const parsed = new URL(trimmed);
    parsed.searchParams.delete('sslmode');
    parsed.searchParams.delete('uselibpqcompat');
    normalized = parsed.toString();
  } catch {
    // Keep original connection string if not standard URL format
  }

  return {
    connectionString: normalized,
    max,
    ssl: { rejectUnauthorized: false },
  };
}
