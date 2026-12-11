/**
 * sync-operational-data.mjs
 *
 * Reads the KCIC operational master data Excel and emits a canonical,
 * committed JSON artifact consumed by `prisma/seed.ts`.
 *
 * Source of truth: src/app/data/Data Kendaraan Operasional Kantor.xlsx
 * Output:          prisma/operational-data.generated.json
 *
 * Re-run whenever the Excel changes:
 *   node scripts/sync-operational-data.mjs
 */
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXCEL = path.join(__dirname, '..', 'src', 'app', 'data', 'Data Kendaraan Operasional Kantor.xlsx');
const OUT = path.join(__dirname, '..', 'prisma', 'operational-data.generated.json');

// Canonical hub definitions (SSOT coordinates from src/lib/operational-locations.ts).
// Codes are the names themselves — no numeric codes.
const LOCATIONS = [
  { name: 'Halim', code: 'Halim', latitude: -6.2443, longitude: 106.8863 },
  { name: 'Karawang', code: 'Karawang', latitude: -6.3712, longitude: 107.2885 },
  { name: 'Padalarang', code: 'Padalarang', latitude: -6.8407, longitude: 107.4988 },
  { name: 'Tegalluar Station', code: 'Tegalluar Station', latitude: -6.9644, longitude: 107.7126 },
];

// Excel hub label -> canonical Location.code (name-based).
const HUB_NAME_TO_CODE = {
  HALIM: 'Halim',
  KARAWANG: 'Karawang',
  PADALARANG: 'Padalarang',
  TEGALLUAR: 'Tegalluar Station',
};

// Slug per hub for synthetic credential synthesis (email/license).
const HUB_SLUG = {
  Halim: 'halim',
  Karawang: 'karawang',
  Padalarang: 'padalarang',
  'Tegalluar Station': 'tegalluar',
};

const norm = (s) =>
  String(s ?? '')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

// Explicit model map: normalized "JENIS MOBIL" -> { brand, model, type, seats }.
const MODEL_MAP = {
  'LEXUS RX 300 F SPORT 4X2AT': { brand: 'Lexus', model: 'RX 300 F Sport', type: 'SUV', seats: 5 },
  'TOYOTA RUSH 1.5S AT': { brand: 'Toyota', model: 'Rush 1.5S', type: 'SUV', seats: 7 },
  'HILUX DOUBLE CABIN 4X4': { brand: 'Toyota', model: 'Hilux Double Cabin 4x4', type: 'TRUCK', seats: 5 },
  'MITSUBISHI PAJERO SPO 2 4L DAKAR': { brand: 'Mitsubishi', model: 'Pajero Sport Dakar 2.4L', type: 'SUV', seats: 7 },
  'ISUZU NLR 85U - EBYIN1 4X2 MT (ELF)': { brand: 'Isuzu', model: 'NLR 85U (Elf)', type: 'TRUCK', seats: 3 },
  'MITSUBISHI TRITON SINGLE CABIN': { brand: 'Mitsubishi', model: 'Triton Single Cabin', type: 'TRUCK', seats: 3 },
  'TOYOTA FORTUNER 2.8 VRZ 4X4 AT': { brand: 'Toyota', model: 'Fortuner 2.8 VRZ', type: 'SUV', seats: 7 },
  'TOYOTA HILUX 24EDC4WM ( 125': { brand: 'Toyota', model: 'Hilux', type: 'TRUCK', seats: 5 },
  'TOYOTA HIACE': { brand: 'Toyota', model: 'HiAce Commuter', type: 'VAN', seats: 12 },
  'TOYOTA RUSH': { brand: 'Toyota', model: 'Rush', type: 'SUV', seats: 7 },
  'ISUZU ELF': { brand: 'Isuzu', model: 'Elf', type: 'TRUCK', seats: 3 },
  'TOYOTA ALPHARD 2.5 G AT': { brand: 'Toyota', model: 'Alphard 2.5 G', type: 'MPV', seats: 7 },
  'TOYOTA KIJANG INNOVA 2.0G': { brand: 'Toyota', model: 'Kijang Innova 2.0G', type: 'MPV', seats: 7 },
  'MITSUBISHI L300 PUFB-R (4X2) MT': { brand: 'Mitsubishi', model: 'L300', type: 'TRUCK', seats: 3 },
  'MITSUBISHI PAJERO SP 25L GLX 4X4': { brand: 'Mitsubishi', model: 'Pajero Sport GLX 2.5L', type: 'SUV', seats: 7 },
  'MITSUBISHI PAJERO SPO 2,4L DAKAR 4W8': { brand: 'Mitsubishi', model: 'Pajero Sport Dakar 2.4L', type: 'SUV', seats: 7 },
  'ISUZU NMR 81U - HAYIN4 4X2 MT (TRUCK DOUBLE)': { brand: 'Isuzu', model: 'NMR 81U (Double Cab)', type: 'TRUCK', seats: 3 },
  'ISUZU NLR85U - EAYIN1 4X2 MT (TRUCK ENGKEL)': { brand: 'Isuzu', model: 'NLR85U (Engkel)', type: 'TRUCK', seats: 3 },
  'TOYOTA KIJANG INNOVA2.OG': { brand: 'Toyota', model: 'Kijang Innova 2.0G', type: 'MPV', seats: 7 },
  'TOYOTA HIACE COMTERMTKDH223R': { brand: 'Toyota', model: 'HiAce Commuter', type: 'VAN', seats: 12 },
  'TOYOTA HILUXPICKUP24DSL4X4M': { brand: 'Toyota', model: 'Hilux Pickup 4x4', type: 'TRUCK', seats: 5 },
  'ISUZUNLR85U-EBYIN1 4X2 (ELF)': { brand: 'Isuzu', model: 'NLR85U (Elf)', type: 'TRUCK', seats: 3 },
  'ISUZU NMR 81U - HAYIN4 4X2 MT': { brand: 'Isuzu', model: 'NMR 81U', type: 'TRUCK', seats: 3 },
  'TOYOTA FORTUNER': { brand: 'Toyota', model: 'Fortuner', type: 'SUV', seats: 7 },
  'MITSUBISHI HILUX': { brand: 'Toyota', model: 'Hilux', type: 'TRUCK', seats: 5 }, // source typo: Hilux is Toyota
  'MITSUBISHI PAJERO': { brand: 'Mitsubishi', model: 'Pajero', type: 'SUV', seats: 7 },
  'MITSUBISHI L300': { brand: 'Mitsubishi', model: 'L300', type: 'TRUCK', seats: 3 },
  'TOYOTA INNOVA': { brand: 'Toyota', model: 'Innova', type: 'MPV', seats: 7 },
  'WULING ALMAZ': { brand: 'Wuling', model: 'Almaz', type: 'SUV', seats: 7 },
  'ISUZU LIGHT TRUCK': { brand: 'Isuzu', model: 'Light Truck', type: 'TRUCK', seats: 3 },
  'ISUZU TRUCK FVR': { brand: 'Isuzu', model: 'FVR', type: 'TRUCK', seats: 3 },
  'MITSUBISHI TRITON': { brand: 'Mitsubishi', model: 'Triton', type: 'TRUCK', seats: 3 },
  'BUS': { brand: 'Bus', model: 'Bus', type: 'VAN', seats: 20 },
  'DONGFENG': { brand: 'Dongfeng', model: 'Truck', type: 'TRUCK', seats: 3 },
};

// Cells that are not vehicles.
const NOISE = new Set(['MENYETUJUI', 'PT. KCIC', '']);

const TRANSMISSION_MAP = {
  MATIC: 'AUTOMATIC',
  MANUAL: 'MANUAL',
};

function classify(raw) {
  const key = norm(raw);
  if (MODEL_MAP[key]) return { ...MODEL_MAP[key], matched: true };

  // Keyword fallback (should rarely trigger).
  const s = key;
  let brand = null;
  for (const [k, v] of Object.entries({
    LEXUS: 'Lexus', TOYOTA: 'Toyota', MITSUBISHI: 'Mitsubishi', ISUZU: 'Isuzu',
    WULING: 'Wuling', DONGFENG: 'Dongfeng', SUZUKI: 'Suzuki', HONDA: 'Honda',
    DAIHATSU: 'Daihatsu', NISSAN: 'Nissan', HINO: 'Hino',
  })) if (s.includes(k)) brand = v;

  let type = 'SUV';
  if (s.includes('BUS')) type = 'VAN';
  else if (/(TRUCK|TRITON|HILUX|ELF|NLR|NMR|L300|CARRY|FVR|LIGHT TRUCK|COLT|D-?MAX)/.test(s)) type = 'TRUCK';
  else if (/(HIACE|COMMUTER|VAN|MICROBUS)/.test(s)) type = 'VAN';
  else if (/(INNOVA|ALPHARD|AVANZA|XPANDER|VELOZ|MPV|STARGAZER|LIVINA)/.test(s)) type = 'MPV';
  else if (/(BRIO|SEDAN|CITY|VIOS|CAMRY)/.test(s)) type = 'SEDAN';

  const seats = type === 'TRUCK' ? 3 : type === 'VAN' ? 12 : type === 'MPV' ? 7 : type === 'SEDAN' ? 5 : 7;
  return { brand: brand || 'Unknown', model: raw.trim(), type, seats, matched: false };
}

async function main() {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(EXCEL);

  const s1 = wb.getWorksheet('DATA UNIT KENDARAAN KCIC'); // vehicles, header row 3, data from row 5
  const s0 = wb.getWorksheet('DRIVER & UNIT KENDARAAN'); // driver<->unit mapping

  // Build plate -> hub lookup from sheet 0 (for empty-hub fallback).
  const plateToHub = new Map();
  for (let r = 2; r <= s0.rowCount; r++) {
    const status = norm(s0.getRow(r).getCell(1).value);
    const plat = String(s0.getRow(r).getCell(3).value ?? '').trim().toUpperCase();
    const unit = norm(s0.getRow(r).getCell(8).value); // "UNIT HALIM" etc.
    if (!plat) continue;
    const m = unit.match(/(HALIM|KARAWANG|PADALARANG|TEGALLUAR)/) || status.match(/OMC (HALIM|KARAWANG|PADALARANG|TEGALLUAR)/);
    if (m && HUB_NAME_TO_CODE[m[1]]) plateToHub.set(plat, HUB_NAME_TO_CODE[m[1]]);
  }

  // ---- Vehicles (sheet 1) ----
  const vehicles = [];
  const dupPlates = [];
  const seenPlates = new Set();
  const emptyHub = [];
  const skippedNoise = [];

  for (let r = 5; r <= s1.rowCount; r++) {
    const plate = String(s1.getRow(r).getCell(3).value ?? '').trim().toUpperCase();
    const jenis = String(s1.getRow(r).getCell(2).value ?? '').trim();
    const transmisi = norm(s1.getRow(r).getCell(7).value);
    const hubRaw = String(s1.getRow(r).getCell(15).value ?? '').trim().toUpperCase();

    if (!plate) {
      if (jenis && !NOISE.has(norm(jenis))) skippedNoise.push(`r${r}: "${jenis}"`);
      continue;
    }

    const kind = norm(jenis);
    if (NOISE.has(kind)) {
      skippedNoise.push(`r${r}: plate=${plate} jenis="${jenis}" (noise)`);
      continue;
    }

    const cls = classify(jenis);

    let hubCode = HUB_NAME_TO_CODE[hubRaw] || plateToHub.get(plate);
    if (!hubCode) {
      emptyHub.push({ plate, jenis, hubRaw });
      hubCode = 'Halim'; // safe default; reviewed in report
    }

    if (seenPlates.has(plate)) {
      dupPlates.push(plate);
      continue; // keep first occurrence only
    }
    seenPlates.add(plate);

    vehicles.push({
      plateNumber: plate,
      brand: cls.brand,
      model: cls.model,
      vehicleType: cls.type,
      seatingCapacity: cls.seats,
      transmission: TRANSMISSION_MAP[transmisi] ?? null,
      hubCode,
    });
  }

  // ---- Drivers (sheet 0, OMC only) ----
  const driversRaw = [];
  for (let r = 2; r <= s0.rowCount; r++) {
    const status = norm(s0.getRow(r).getCell(1).value);
    const nama = String(s0.getRow(r).getCell(2).value ?? '').trim();
    if (!status.startsWith('OMC ')) continue;
    const hubName = status.replace('OMC ', '').trim();
    const hubCode = HUB_NAME_TO_CODE[hubName];
    if (!hubCode) continue;
    if (!nama || nama === '-') continue; // unassigned pool vehicle, not a driver

    // Split combined names ("SARIPUDIN & YANGYANG").
    const names = nama.split(/&|,|;/).map((n) => n.trim()).filter((n) => n && n !== '-');
    for (const n of names) {
      driversRaw.push({ name: n, hubCode });
    }
  }

  // Stable sort first so synthetic phone indices are deterministic.
  driversRaw.sort((a, b) => a.hubCode.localeCompare(b.hubCode) || a.name.localeCompare(b.name));

  // Deterministic email/phone/license per hub.
  const seqByHub = new Map();
  const drivers = driversRaw.map((d, i) => {
    const seq = (seqByHub.get(d.hubCode) || 0) + 1;
    seqByHub.set(d.hubCode, seq);
    const slug = HUB_SLUG[d.hubCode] || 'unknown';
    return {
      name: d.name,
      email: `driver.${slug}.${String(seq).padStart(2, '0')}@kcic.co.id`,
      phone: `0812${String(i + 1).padStart(8, '0')}`,
      licenseNumber: `SIM-${slug.toUpperCase()}-${String(seq).padStart(4, '0')}`,
      hubCode: d.hubCode,
    };
  });

  // Sort vehicles for stable output.
  vehicles.sort((a, b) => a.plateNumber.localeCompare(b.plateNumber));

  const out = {
    generatedAt: new Date().toISOString(),
    source: 'src/app/data/Data Kendaraan Operasional Kantor.xlsx',
    locations: LOCATIONS,
    vehicles,
    drivers,
  };

  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');

  // ---- Report ----
  const vehByHub = {};
  for (const v of vehicles) vehByHub[v.hubCode] = (vehByHub[v.hubCode] || 0) + 1;
  const drvByHub = {};
  for (const d of drivers) drvByHub[d.hubCode] = (drvByHub[d.hubCode] || 0) + 1;
  const unmatched = vehicles.filter((v) => v.brand === 'Unknown' || v.model.includes('( 125'));

  console.log('Wrote', path.relative(process.cwd(), OUT));
  console.log('Vehicles:', vehicles.length, JSON.stringify(vehByHub));
  console.log('Drivers:', drivers.length, JSON.stringify(drvByHub));
  console.log('Duplicate plates skipped:', JSON.stringify(dupPlates));
  console.log('Empty-hub (defaulted to Halim):', JSON.stringify(emptyHub));
  console.log('Skipped noise rows:', skippedNoise.length, JSON.stringify(skippedNoise));
  console.log('Unmatched/fallback models:', unmatched.length, JSON.stringify(unmatched));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
