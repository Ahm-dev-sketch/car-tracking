import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeDropdownGeometry,
  filterSearchableOptions,
  findNextEnabledIndex,
  matchesSearchQuery,
  type SearchableSelectOption,
} from './SearchableSelect';

const DRIVER_OPTIONS: SearchableSelectOption[] = [
  {
    value: 'drv-1',
    label: 'Bambang Sutrisno',
    subLabel: 'Halim (102) · 081200000001',
    searchText: 'Bambang Sutrisno 081200000001 102 Halim Online Hadir',
  },
  {
    value: 'drv-2',
    label: 'Agus Setiawan',
    subLabel: 'Karawang (202) · 081200000002',
    searchText: 'Agus Setiawan 081200000002 202 Karawang Offline Cuti',
    disabled: true,
    disabledReason: 'Cuti',
  },
  {
    value: 'drv-3',
    label: 'Dedi Kurniawan',
    subLabel: 'Tegalluar Depo (502) · 081200000003',
    searchText: 'Dedi Kurniawan 081200000003 502 Tegalluar Depo Online Hadir',
  },
];

const VEHICLE_OPTIONS: SearchableSelectOption[] = [
  {
    value: 'veh-1',
    label: 'D 8888 GH',
    subLabel: 'Toyota Innova Zenix · 7 kursi · Halim',
    searchText: 'D 8888 GH D8888GH Toyota Innova Zenix 7 kursi 102 Halim',
  },
  {
    value: 'veh-2',
    label: 'B 1021 KCF',
    subLabel: 'Toyota Hiace · 12 kursi · Karawang',
    searchText: 'B 1021 KCF B1021KCF Toyota Hiace 12 kursi 202 Karawang',
  },
];

describe('SearchableSelect helpers', () => {
  it('supports case-insensitive multi-keyword filtering', () => {
    expect(filterSearchableOptions(DRIVER_OPTIONS, 'bambang halim').map((o) => o.value)).toEqual([
      'drv-1',
    ]);
    expect(filterSearchableOptions(VEHICLE_OPTIONS, '8888 innova').map((o) => o.value)).toEqual([
      'veh-1',
    ]);
    expect(filterSearchableOptions(DRIVER_OPTIONS, 'bambang karawang')).toEqual([]);
  });

  it('matches license plates with and without spaces', () => {
    expect(matchesSearchQuery(VEHICLE_OPTIONS[0], 'd8888gh')).toBe(true);
    expect(matchesSearchQuery(VEHICLE_OPTIONS[0], 'D 8888 GH')).toBe(true);
    expect(matchesSearchQuery(VEHICLE_OPTIONS[0], 'd8888')).toBe(true);
    expect(matchesSearchQuery(VEHICLE_OPTIONS[1], 'B1021KCF')).toBe(true);
  });

  it('skips disabled options during keyboard navigation and wraps cleanly', () => {
    // Index 0 -> next enabled skips disabled index 1 -> lands on 2
    expect(findNextEnabledIndex(DRIVER_OPTIONS, 0, 1)).toBe(2);
    // Index 2 -> next enabled wraps to 0
    expect(findNextEnabledIndex(DRIVER_OPTIONS, 2, 1)).toBe(0);
    // Index 2 -> previous enabled skips disabled index 1 -> lands on 0
    expect(findNextEnabledIndex(DRIVER_OPTIONS, 2, -1)).toBe(0);
    // All disabled returns -1
    expect(findNextEnabledIndex([{ disabled: true }, { disabled: true }], 0, 1)).toBe(-1);
  });

  it('keeps dropdown within mobile viewport and flips upward when bottom space is tight', () => {
    const mobileDown = computeDropdownGeometry(
      { left: 20, right: 370, top: 150, bottom: 194, width: 350 },
      { width: 390, height: 844 }
    );
    expect(mobileDown.openUpward).toBe(false);
    expect(mobileDown.left).toBeGreaterThanOrEqual(8);
    expect(mobileDown.left + mobileDown.width).toBeLessThanOrEqual(382);

    const mobileUp = computeDropdownGeometry(
      { left: 300, right: 380, top: 680, bottom: 724, width: 280 },
      { width: 390, height: 844 }
    );
    expect(mobileUp.openUpward).toBe(true);
    expect(mobileUp.left + mobileUp.width).toBeLessThanOrEqual(382);
    expect(mobileUp.bottom).toBeGreaterThan(0);
  });

  it('portals inside closest <dialog> and intercepts Escape/cancel in capture phase', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/components/ui/SearchableSelect.tsx'),
      'utf8'
    );
    expect(src).toContain("trigger?.closest('dialog') ?? null");
    expect(src).toContain('setPortalTarget(dialog ?? document.body)');
    expect(src).toContain("dialog.addEventListener('cancel', handleDialogCancel, true)");
    expect(src).toContain("dialog.addEventListener('keydown', handleKeyDownCapture, true)");
    expect(src).toContain('event.preventDefault();');
    expect(src).toContain('event.stopPropagation();');
  });
});
