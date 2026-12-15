import ExcelJS from 'exceljs';
import { AttendanceStatus } from '@prisma/client';
import { sanitizeExcelCell } from '@/lib/excel-sanitize';

const COLOR_HEADER_BG = 'BE123C';
const COLOR_DARK_CRIMSON = '4C0519';
const COLOR_WHITE = 'FFFFFF';
const COLOR_ROW_ALT = 'FFF1F2';
const COLOR_BORDER = 'E4E4E7';

export interface AttendanceSummaryExcelRow {
  no: number;
  driverName: string;
  contact: string;
  present: number;
  leave: number;
  sick: number;
  permission: number;
  absent: number;
  attendanceRatePct: number;
  totalTrips: number;
  totalKm: number;
}

export interface AttendanceDailyExcelRow {
  date: string;
  dayName: string;
  driverName: string;
  status: AttendanceStatus;
  statusLabel: string;
  notes: string;
  recordedByName: string;
  tripCount: number;
}

function formatWibNow(): string {
  return (
    new Date()
      .toLocaleString('id-ID', {
        timeZone: 'Asia/Jakarta',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
      .replace(/\./g, ':') + ' WIB'
  );
}

function styleBanner(
  sheet: ExcelJS.Worksheet,
  lastColLetter: string,
  subtitle: string,
  periodLabel: string,
  adminLabel: string
) {
  sheet.mergeCells(`A1:${lastColLetter}1`);
  const c1 = sheet.getCell('A1');
  c1.value = 'PT KERETA CEPAT INDONESIA CHINA (KCIC)';
  c1.font = { name: 'Calibri', size: 15, bold: true, color: { argb: COLOR_DARK_CRIMSON } };
  c1.alignment = { vertical: 'middle', horizontal: 'left' };
  sheet.getRow(1).height = 24;

  sheet.mergeCells(`A2:${lastColLetter}2`);
  const c2 = sheet.getCell('A2');
  c2.value = subtitle;
  c2.font = { name: 'Calibri', size: 12, bold: true, color: { argb: '18181B' } };
  c2.alignment = { vertical: 'middle', horizontal: 'left' };
  sheet.getRow(2).height = 20;

  sheet.mergeCells(`A3:${lastColLetter}3`);
  const c3 = sheet.getCell('A3');
  c3.value = `Periode: ${periodLabel}  |  Dicetak pada: ${formatWibNow()}  |  Admin: ${adminLabel}`;
  c3.font = { name: 'Calibri', size: 10, italic: true, color: { argb: '71717A' } };
  c3.alignment = { vertical: 'middle', horizontal: 'left' };
  sheet.getRow(3).height = 18;
  sheet.getRow(4).height = 10;
}

function applyHeaderRow(
  sheet: ExcelJS.Worksheet,
  rowNumber: number,
  columns: Array<{ header: string; width: number }>
) {
  const row = sheet.getRow(rowNumber);
  row.height = 28;
  columns.forEach((col, idx) => {
    const cell = row.getCell(idx + 1);
    cell.value = col.header;
    cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: COLOR_WHITE } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLOR_HEADER_BG } };
    cell.border = {
      top: { style: 'medium', color: { argb: COLOR_DARK_CRIMSON } },
      bottom: { style: 'medium', color: { argb: COLOR_DARK_CRIMSON } },
      left: { style: 'thin', color: { argb: 'FDA4AF' } },
      right: { style: 'thin', color: { argb: 'FDA4AF' } },
    };
    sheet.getColumn(idx + 1).width = col.width;
  });
}

export async function buildAttendanceWorkbook(input: {
  startDate: string;
  endDate: string;
  adminName: string;
  summaryRows: AttendanceSummaryExcelRow[];
  dailyLogs: AttendanceDailyExcelRow[];
}): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'PT Kereta Cepat Indonesia China';
  workbook.lastModifiedBy = input.adminName;
  workbook.created = new Date();
  workbook.modified = new Date();

  const periodLabel = `${input.startDate} s/d ${input.endDate}`;

  // Sheet 1: Ringkasan Kehadiran
  const summarySheet = workbook.addWorksheet('Ringkasan Kehadiran', {
    views: [{ showGridLines: true }],
    pageSetup: { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });

  styleBanner(
    summarySheet,
    'K',
    'REKAPITULASI KEHADIRAN PENGEMUDI (DRIVER) & PRODUKTIVITAS TRIP',
    periodLabel,
    input.adminName
  );

  const summaryCols = [
    { header: 'No', width: 6 },
    { header: 'Nama Driver', width: 24 },
    { header: 'Email/Kontak', width: 34 },
    { header: 'Hadir', width: 10 },
    { header: 'Cuti', width: 10 },
    { header: 'Sakit', width: 10 },
    { header: 'Izin', width: 10 },
    { header: 'Alpha', width: 10 },
    { header: 'Tingkat Kehadiran (%)', width: 22 },
    { header: 'Total Trip', width: 14 },
    { header: 'Total KM', width: 14 },
  ];

  const headerRowNum = 5;
  applyHeaderRow(summarySheet, headerRowNum, summaryCols);

  input.summaryRows.forEach((row, idx) => {
    const excelRow = summarySheet.getRow(headerRowNum + 1 + idx);
    excelRow.height = 24;
    const bg = idx % 2 === 1 ? COLOR_ROW_ALT : COLOR_WHITE;

    const values: ExcelJS.CellValue[] = [
      row.no,
      sanitizeExcelCell(row.driverName),
      sanitizeExcelCell(row.contact),
      row.present,
      row.leave,
      row.sick,
      row.permission,
      row.absent,
      row.attendanceRatePct,
      row.totalTrips,
      row.totalKm,
    ];

    values.forEach((val, cIdx) => {
      const cell = excelRow.getCell(cIdx + 1);
      cell.value = val;
      cell.font = { name: 'Calibri', size: 10, color: { argb: '18181B' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
      cell.border = {
        top: { style: 'thin', color: { argb: COLOR_BORDER } },
        bottom: { style: 'thin', color: { argb: COLOR_BORDER } },
        left: { style: 'thin', color: { argb: COLOR_BORDER } },
        right: { style: 'thin', color: { argb: COLOR_BORDER } },
      };

      if (cIdx === 0 || (cIdx >= 3 && cIdx <= 9)) {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
      } else if (cIdx === 10) {
        cell.alignment = { vertical: 'middle', horizontal: 'right' };
        cell.numFmt = '#,##0.00';
      } else {
        cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
      }

      if (cIdx === 8) {
        cell.numFmt = '0.0"%"';
        cell.font = {
          name: 'Calibri',
          size: 10,
          bold: true,
          color: { argb: row.attendanceRatePct >= 80 ? '15803D' : COLOR_DARK_CRIMSON },
        };
      }
    });
  });

  // Sheet 2: Log Harian
  const logSheet = workbook.addWorksheet('Log Harian', {
    views: [{ showGridLines: true }],
    pageSetup: { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });

  styleBanner(
    logSheet,
    'G',
    'LOG HARIAN KEHADIRAN PENGEMUDI (INPUT ADMIN)',
    periodLabel,
    input.adminName
  );

  const logCols = [
    { header: 'Tanggal', width: 15 },
    { header: 'Hari', width: 14 },
    { header: 'Nama Driver', width: 24 },
    { header: 'Status Kehadiran', width: 18 },
    { header: 'Keterangan', width: 34 },
    { header: 'Diinput Oleh (Admin)', width: 24 },
    { header: 'Jumlah Trip Hari Itu', width: 20 },
  ];

  applyHeaderRow(logSheet, headerRowNum, logCols);

  input.dailyLogs.forEach((log, idx) => {
    const excelRow = logSheet.getRow(headerRowNum + 1 + idx);
    excelRow.height = 24;
    const bg = idx % 2 === 1 ? COLOR_ROW_ALT : COLOR_WHITE;

    const values: ExcelJS.CellValue[] = [
      log.date,
      log.dayName,
      sanitizeExcelCell(log.driverName),
      sanitizeExcelCell(log.statusLabel),
      sanitizeExcelCell(log.notes || '-'),
      sanitizeExcelCell(log.recordedByName),
      log.tripCount,
    ];

    values.forEach((val, cIdx) => {
      const cell = excelRow.getCell(cIdx + 1);
      cell.value = val;
      cell.font = { name: 'Calibri', size: 10, color: { argb: '18181B' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
      cell.border = {
        top: { style: 'thin', color: { argb: COLOR_BORDER } },
        bottom: { style: 'thin', color: { argb: COLOR_BORDER } },
        left: { style: 'thin', color: { argb: COLOR_BORDER } },
        right: { style: 'thin', color: { argb: COLOR_BORDER } },
      };

      if (cIdx === 0 || cIdx === 1 || cIdx === 3 || cIdx === 6) {
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
      } else {
        cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
      }

      if (cIdx === 3) {
        cell.font = {
          name: 'Calibri',
          size: 10,
          bold: true,
          color: {
            argb:
              log.status === AttendanceStatus.PRESENT
                ? '15803D'
                : log.status === AttendanceStatus.ABSENT
                ? COLOR_HEADER_BG
                : 'B45309',
          },
        };
      }
    });
  });

  return workbook;
}
