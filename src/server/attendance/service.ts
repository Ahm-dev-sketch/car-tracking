import { AttendanceStatus, Prisma, TripStatus } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { ApiError } from '@/lib/errors';
import { logAuditEvent } from '@/server/audit';
import {
  formatWibDateKey,
  getWibDayNameId,
  resolveWibDateRange,
  wibDateKeyToEndTimestamp,
  wibDateKeyToStartTimestamp,
  wibDateKeyToUtcDateColumn,
} from '@/lib/jakarta-time';

export const NON_WORKING_ATTENDANCE_STATUSES = new Set<AttendanceStatus>([
  AttendanceStatus.LEAVE,
  AttendanceStatus.SICK,
  AttendanceStatus.PERMISSION,
  AttendanceStatus.ABSENT,
]);

export function formatAttendanceStatusId(status: AttendanceStatus): string {
  switch (status) {
    case AttendanceStatus.PRESENT:
      return 'Hadir';
    case AttendanceStatus.LEAVE:
      return 'Cuti';
    case AttendanceStatus.SICK:
      return 'Sakit';
    case AttendanceStatus.PERMISSION:
      return 'Izin';
    case AttendanceStatus.ABSENT:
      return 'Alpha';
  }
}

export interface AttendanceMutationContext {
  actorUserId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export async function getAttendanceMapForDate(
  dateKey: string,
  driverIds?: string[]
): Promise<Map<string, { status: AttendanceStatus; notes: string | null }>> {
  const map = new Map<string, { status: AttendanceStatus; notes: string | null }>();
  if (!prisma.driverAttendance?.findMany) {
    return map;
  }
  const dateCol = wibDateKeyToUtcDateColumn(dateKey);
  const rows = await prisma.driverAttendance.findMany({
    where: {
      date: dateCol,
      ...(driverIds && driverIds.length > 0 ? { driverId: { in: driverIds } } : {}),
    },
    select: {
      driverId: true,
      status: true,
      notes: true,
    },
  });

  for (const row of rows) {
    map.set(row.driverId, { status: row.status, notes: row.notes ?? null });
  }
  return map;
}

export async function assertDriverAttendanceAvailable(
  tx: Pick<Prisma.TransactionClient, 'driverAttendance'>,
  driverId: string,
  tripDate: Date
): Promise<void> {
  if (!tx.driverAttendance?.findUnique) return;
  const dateKey = formatWibDateKey(tripDate);
  const record = await tx.driverAttendance.findUnique({
    where: {
      driverId_date: {
        driverId,
        date: wibDateKeyToUtcDateColumn(dateKey),
      },
    },
    select: { status: true, notes: true },
  });

  if (record && NON_WORKING_ATTENDANCE_STATUSES.has(record.status)) {
    const label = formatAttendanceStatusId(record.status);
    throw new ApiError(
      409,
      'DRIVER_ATTENDANCE_UNAVAILABLE',
      `Driver tidak dapat ditugaskan karena berstatus ${label} pada tanggal ${dateKey}`
    );
  }
}

export async function listDriverAttendance(filters: {
  date?: string | null;
  preset?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  search?: string | null;
  status?: AttendanceStatus | null;
  driverId?: string | null;
}) {
  const todayKey = formatWibDateKey(new Date());
  const selectedDateKey =
    filters.date && /^\d{4}-\d{2}-\d{2}$/.test(filters.date) ? filters.date : todayKey;

  const range = resolveWibDateRange({
    preset: filters.preset ?? 'month',
    startDate: filters.startDate,
    endDate: filters.endDate,
  });

  const search = filters.search?.trim() || '';

  const driverWhere: Prisma.DriverWhereInput = {
    user: {
      isActive: true,
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    },
    ...(filters.driverId ? { id: filters.driverId } : {}),
  };

  const [drivers, dailyAttendanceRows, periodAttendanceRows] = await Promise.all([
    prisma.driver.findMany({
      where: driverWhere,
      include: {
        user: { select: { id: true, name: true, email: true, phone: true, isActive: true } },
      },
      orderBy: { user: { name: 'asc' } },
    }),
    prisma.driverAttendance.findMany({
      where: {
        date: wibDateKeyToUtcDateColumn(selectedDateKey),
        ...(filters.driverId ? { driverId: filters.driverId } : {}),
      },
      include: {
        recordedBy: { select: { id: true, name: true, email: true } },
      },
    }),
    prisma.driverAttendance.findMany({
      where: {
        date: {
          gte: wibDateKeyToUtcDateColumn(range.startKey),
          lte: wibDateKeyToUtcDateColumn(range.endKey),
        },
        ...(filters.driverId ? { driverId: filters.driverId } : {}),
        ...(filters.status ? { status: filters.status } : {}),
        ...(search
          ? {
              driver: {
                OR: [
                  { licenseNumber: { contains: search, mode: 'insensitive' } },
                  {
                    user: {
                      OR: [
                        { name: { contains: search, mode: 'insensitive' } },
                        { email: { contains: search, mode: 'insensitive' } },
                      ],
                    },
                  },
                ],
              },
            }
          : {}),
      },
      include: {
        driver: {
          include: {
            user: { select: { id: true, name: true, email: true, phone: true } },
          },
        },
        recordedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: [{ date: 'desc' }, { driver: { user: { name: 'asc' } } }],
    }),
  ]);

  const dailyMap = new Map(dailyAttendanceRows.map((row) => [row.driverId, row]));

  const dailyRows = drivers
    .map((driver) => {
      const rec = dailyMap.get(driver.id);
      return {
        driverId: driver.id,
        driverName: driver.user.name,
        email: driver.user.email,
        phone: driver.user.phone,
        licenseNumber: driver.licenseNumber,
        date: selectedDateKey,
        status: rec?.status ?? null,
        notes: rec?.notes ?? '',
        recordedByName: rec?.recordedBy?.name ?? null,
        updatedAt: rec?.updatedAt?.toISOString() ?? null,
      };
    })
    .filter((row) => (!filters.status ? true : row.status === filters.status));

  const summary = {
    present: periodAttendanceRows.filter((r) => r.status === AttendanceStatus.PRESENT).length,
    leave: periodAttendanceRows.filter((r) => r.status === AttendanceStatus.LEAVE).length,
    sick: periodAttendanceRows.filter((r) => r.status === AttendanceStatus.SICK).length,
    permission: periodAttendanceRows.filter((r) => r.status === AttendanceStatus.PERMISSION).length,
    absent: periodAttendanceRows.filter((r) => r.status === AttendanceStatus.ABSENT).length,
    totalRecords: periodAttendanceRows.length,
  };

  const historyRows = periodAttendanceRows.map((r) => {
    const dateStr = r.date.toISOString().slice(0, 10);
    return {
      id: r.id,
      driverId: r.driverId,
      driverName: r.driver.user.name,
      email: r.driver.user.email,
      phone: r.driver.user.phone,
      date: dateStr,
      dayName: getWibDayNameId(dateStr),
      status: r.status,
      notes: r.notes ?? '',
      recordedByName: r.recordedBy.name,
      updatedAt: r.updatedAt.toISOString(),
    };
  });

  return {
    selectedDate: selectedDateKey,
    range: {
      startDate: range.startKey,
      endDate: range.endKey,
      preset: range.preset,
    },
    summary,
    dailyRows,
    historyRows,
  };
}

export async function upsertDriverAttendance(
  adminId: string,
  input: {
    driverId: string;
    date: string;
    status: AttendanceStatus;
    notes?: string | null;
  },
  ctx?: AttendanceMutationContext
) {
  const driver = await prisma.driver.findUnique({
    where: { id: input.driverId },
    include: { user: { select: { id: true, name: true } } },
  });
  if (!driver) {
    throw new ApiError(404, 'DRIVER_NOT_FOUND', 'Driver not found');
  }

  const dateCol = wibDateKeyToUtcDateColumn(input.date);
  const normalizedNotes = input.notes?.trim() ? input.notes.trim() : null;

  const saved = await prisma.driverAttendance.upsert({
    where: {
      driverId_date: {
        driverId: input.driverId,
        date: dateCol,
      },
    },
    update: {
      status: input.status,
      notes: normalizedNotes,
      recordedById: adminId,
    },
    create: {
      driverId: input.driverId,
      date: dateCol,
      status: input.status,
      notes: normalizedNotes,
      recordedById: adminId,
    },
    include: {
      driver: { include: { user: { select: { id: true, name: true, email: true } } } },
      recordedBy: { select: { id: true, name: true, email: true } },
    },
  });

  await logAuditEvent({
    actorUserId: ctx?.actorUserId ?? adminId,
    action: 'driver_attendance.upsert',
    entityType: 'DriverAttendance',
    entityId: saved.id,
    newValue: {
      driverId: input.driverId,
      date: input.date,
      status: input.status,
      notes: normalizedNotes,
    },
    ip: ctx?.ip,
    userAgent: ctx?.userAgent,
  });

  return {
    id: saved.id,
    driverId: saved.driverId,
    driverName: saved.driver.user.name,
    date: input.date,
    status: saved.status,
    notes: saved.notes ?? '',
    recordedByName: saved.recordedBy.name,
    updatedAt: saved.updatedAt.toISOString(),
  };
}

export async function markAllDriversPresent(
  adminId: string,
  input: {
    date: string;
    driverIds?: string[];
    overwrite?: boolean;
  },
  ctx?: AttendanceMutationContext
) {
  const dateCol = wibDateKeyToUtcDateColumn(input.date);

  const runBulk = async (db: Pick<typeof prisma, 'driver' | 'driverAttendance'>) => {
    const drivers = await db.driver.findMany({
      where: {
        user: { isActive: true },
        ...(input.driverIds && input.driverIds.length > 0 ? { id: { in: input.driverIds } } : {}),
      },
      select: { id: true },
    });

    if (drivers.length === 0) {
      return { updatedCount: 0, skippedCount: 0 };
    }

    const existingRows = await db.driverAttendance.findMany({
      where: {
        date: dateCol,
        driverId: { in: drivers.map((d) => d.id) },
      },
      select: { driverId: true },
    });
    const existingSet = new Set(existingRows.map((r) => r.driverId));

    const targetDrivers = input.overwrite
      ? drivers
      : drivers.filter((d) => !existingSet.has(d.id));

    if (!input.overwrite && typeof db.driverAttendance.createMany === 'function') {
      if (targetDrivers.length > 0) {
        const res = await db.driverAttendance.createMany({
          data: targetDrivers.map((d) => ({
            driverId: d.id,
            date: dateCol,
            status: AttendanceStatus.PRESENT,
            recordedById: adminId,
          })),
          skipDuplicates: true,
        });
        return {
          updatedCount: res.count,
          skippedCount: drivers.length - res.count,
        };
      }
      return { updatedCount: 0, skippedCount: drivers.length };
    }

    for (const d of targetDrivers) {
      await db.driverAttendance.upsert({
        where: {
          driverId_date: {
            driverId: d.id,
            date: dateCol,
          },
        },
        update: {
          status: AttendanceStatus.PRESENT,
          recordedById: adminId,
        },
        create: {
          driverId: d.id,
          date: dateCol,
          status: AttendanceStatus.PRESENT,
          recordedById: adminId,
        },
      });
    }

    return {
      updatedCount: targetDrivers.length,
      skippedCount: drivers.length - targetDrivers.length,
    };
  };

  const { updatedCount, skippedCount } =
    typeof prisma.$transaction === 'function'
      ? await prisma.$transaction((tx) => runBulk(tx))
      : await runBulk(prisma);

  await logAuditEvent({
    actorUserId: ctx?.actorUserId ?? adminId,
    action: 'driver_attendance.bulk_present',
    entityType: 'DriverAttendance',
    entityId: input.date,
    newValue: {
      date: input.date,
      updatedCount,
      skippedCount,
      overwrite: Boolean(input.overwrite),
    },
    ip: ctx?.ip,
    userAgent: ctx?.userAgent,
  });

  return {
    updatedCount,
    skippedCount,
  };
}

export async function getAttendanceExportDataset(filters: {
  preset?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  search?: string | null;
  status?: AttendanceStatus | null;
  driverId?: string | null;
}) {
  const range = resolveWibDateRange({
    preset: filters.preset ?? 'month',
    startDate: filters.startDate,
    endDate: filters.endDate,
  });

  const search = filters.search?.trim() || '';
  const rangeStartTs = wibDateKeyToStartTimestamp(range.startKey);
  const rangeEndTs = wibDateKeyToEndTimestamp(range.endKey);

  const [drivers, attendances, trips] = await Promise.all([
    prisma.driver.findMany({
      where: {
        user: {
          isActive: true,
          ...(search
            ? {
                OR: [
                  { name: { contains: search, mode: 'insensitive' } },
                  { email: { contains: search, mode: 'insensitive' } },
                ],
              }
            : {}),
        },
        ...(filters.driverId ? { id: filters.driverId } : {}),
      },
      include: {
        user: { select: { id: true, name: true, email: true, phone: true } },
      },
      orderBy: { user: { name: 'asc' } },
    }),
    prisma.driverAttendance.findMany({
      where: {
        date: {
          gte: wibDateKeyToUtcDateColumn(range.startKey),
          lte: wibDateKeyToUtcDateColumn(range.endKey),
        },
        ...(filters.driverId ? { driverId: filters.driverId } : {}),
        ...(filters.status ? { status: filters.status } : {}),
      },
      include: {
        driver: { include: { user: { select: { name: true, email: true, phone: true } } } },
        recordedBy: { select: { name: true, email: true } },
      },
      orderBy: [{ date: 'asc' }, { driver: { user: { name: 'asc' } } }],
    }),
    prisma.trip.findMany({
      where: {
        status: { not: TripStatus.ABORTED },
        startedAt: {
          gte: rangeStartTs,
          lte: rangeEndTs,
        },
        ...(filters.driverId ? { driverId: filters.driverId } : {}),
      },
      select: {
        driverId: true,
        startedAt: true,
        distanceMeters: true,
        startOdometerKm: true,
        endOdometerKm: true,
      },
    }),
  ]);

  const tripStatsByDriver = new Map<string, { totalTrips: number; totalKm: number }>();
  const tripsByDriverDay = new Map<string, number>();

  for (const t of trips) {
    const dayKey = formatWibDateKey(t.startedAt);
    const dayMapKey = `${t.driverId}:${dayKey}`;
    tripsByDriverDay.set(dayMapKey, (tripsByDriverDay.get(dayMapKey) ?? 0) + 1);

    const kmFromOdo =
      t.startOdometerKm !== null &&
      t.startOdometerKm !== undefined &&
      t.endOdometerKm !== null &&
      t.endOdometerKm !== undefined &&
      t.endOdometerKm >= t.startOdometerKm
        ? t.endOdometerKm - t.startOdometerKm
        : null;
    const km = kmFromOdo ?? (t.distanceMeters ? t.distanceMeters / 1000 : 0);

    const existing = tripStatsByDriver.get(t.driverId) ?? { totalTrips: 0, totalKm: 0 };
    existing.totalTrips += 1;
    existing.totalKm += km;
    tripStatsByDriver.set(t.driverId, existing);
  }

  const attendanceByDriver = new Map<string, typeof attendances>();
  for (const row of attendances) {
    const arr = attendanceByDriver.get(row.driverId) ?? [];
    arr.push(row);
    attendanceByDriver.set(row.driverId, arr);
  }

  const summaryRows = drivers.map((d, idx) => {
    const rows = attendanceByDriver.get(d.id) ?? [];
    const present = rows.filter((r) => r.status === AttendanceStatus.PRESENT).length;
    const leave = rows.filter((r) => r.status === AttendanceStatus.LEAVE).length;
    const sick = rows.filter((r) => r.status === AttendanceStatus.SICK).length;
    const permission = rows.filter((r) => r.status === AttendanceStatus.PERMISSION).length;
    const absent = rows.filter((r) => r.status === AttendanceStatus.ABSENT).length;
    const totalMarked = present + leave + sick + permission + absent;
    const attendanceRatePct =
      totalMarked > 0 ? Math.round((present / totalMarked) * 1000) / 10 : 0;
    const tripStats = tripStatsByDriver.get(d.id) ?? { totalTrips: 0, totalKm: 0 };

    return {
      no: idx + 1,
      driverId: d.id,
      driverName: d.user.name,
      contact: `${d.user.email}${d.user.phone ? ` / ${d.user.phone}` : ''}`,
      present,
      leave,
      sick,
      permission,
      absent,
      attendanceRatePct,
      totalTrips: tripStats.totalTrips,
      totalKm: Math.round(tripStats.totalKm * 100) / 100,
    };
  });

  const dailyLogs = attendances.map((a) => {
    const dateKey = a.date.toISOString().slice(0, 10);
    return {
      date: dateKey,
      dayName: getWibDayNameId(dateKey),
      driverName: a.driver.user.name,
      status: a.status,
      statusLabel: formatAttendanceStatusId(a.status),
      notes: a.notes ?? '-',
      recordedByName: a.recordedBy.name,
      tripCount: tripsByDriverDay.get(`${a.driverId}:${dateKey}`) ?? 0,
    };
  });

  return {
    range,
    summaryRows,
    dailyLogs,
  };
}
