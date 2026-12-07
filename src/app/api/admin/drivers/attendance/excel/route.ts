import { NextRequest } from 'next/server';
import { AttendanceStatus } from '@prisma/client';
import { withErrorHandling } from '@/lib/errors';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { getAttendanceExportDataset } from '@/server/attendance/service';
import { buildAttendanceWorkbook } from '@/server/attendance/excel';

export const dynamic = 'force-dynamic';

const VALID_STATUSES = new Set<string>(['PRESENT', 'LEAVE', 'SICK', 'PERMISSION', 'ABSENT']);

export const GET = withRateLimit(
  withErrorHandling(async (req: NextRequest) => {
    const user = await getSessionUser();
    requireRole(user, 'ADMIN');

    const { searchParams } = new URL(req.url);
    const rawStatus = searchParams.get('status');
    const status =
      rawStatus && VALID_STATUSES.has(rawStatus) ? (rawStatus as AttendanceStatus) : null;

    const dataset = await getAttendanceExportDataset({
      preset: searchParams.get('preset'),
      startDate: searchParams.get('startDate'),
      endDate: searchParams.get('endDate'),
      search: searchParams.get('search'),
      status,
      driverId: searchParams.get('driverId'),
    });

    const workbook = await buildAttendanceWorkbook({
      startDate: dataset.range.startKey,
      endDate: dataset.range.endKey,
      adminName: user.name || user.email || 'Admin KCIC',
      summaryRows: dataset.summaryRows,
      dailyLogs: dataset.dailyLogs,
    });

    const buffer = await workbook.xlsx.writeBuffer();
    const periodSlug = `${dataset.range.startKey}_sd_${dataset.range.endKey}`;
    const filename = `Laporan_Kehadiran_Driver_${periodSlug}.xlsx`;

    return new Response(buffer, {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store, max-age=0',
      },
    });
  }),
  RATE_LIMIT_CONFIG.REPORT_EXPORT
);
