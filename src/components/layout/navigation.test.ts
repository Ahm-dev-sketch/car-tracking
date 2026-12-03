import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { onExplicitLogout } from '@/lib/auth-lifecycle';
import { getNavigation, isNavigationActive } from './navigation';

describe('role-based navigation', () => {
  it('keeps each role inside its own workspace', () => {
    for (const role of ['ADMIN', 'DRIVER', 'USER']) {
      const links = getNavigation(role);
      expect(links.length).toBeGreaterThan(0);
      expect(links.every((link) => link.href.startsWith(`/${role.toLowerCase()}`))).toBe(true);
      expect(new Set(links.map((link) => link.href)).size).toBe(links.length);
    }
  });

  it('retains all management destinations and has a safe user default', () => {
    expect(getNavigation('ADMIN').map((link) => link.href)).toEqual(expect.arrayContaining([
      '/admin', '/admin/fleet', '/admin/bookings', '/admin/vehicles', '/admin/drivers', '/admin/trips', '/admin/users',
    ]));
    expect(getNavigation()).toEqual(getNavigation('USER'));
    expect(getNavigation('unknown')).toEqual(getNavigation('USER'));
  });
});

describe('active navigation', () => {
  it('does not highlight home on every child page', () => {
    expect(isNavigationActive('/user', '/user')).toBe(true);
    expect(isNavigationActive('/user/bookings', '/user')).toBe(false);
    expect(isNavigationActive('/admin/fleet', '/admin')).toBe(false);
    expect(isNavigationActive('/driver/history', '/driver')).toBe(false);
  });

  it('matches nested routes only on a path boundary', () => {
    expect(isNavigationActive('/user/bookings/123', '/user/bookings')).toBe(true);
    expect(isNavigationActive('/user/bookings-archive', '/user/bookings')).toBe(false);
    expect(isNavigationActive('/driver/history', '/driver/history')).toBe(true);
    expect(isNavigationActive('/user/vehicles', '/user/tracking')).toBe(false);
  });
});

describe('logout preserves server-side driver session', () => {
  it('NavBar sign-out handler does not call /api/driver/sessions/current/end', () => {
    const navbarSource = fs.readFileSync(
      path.resolve(import.meta.dirname, './NavBar.tsx'),
      'utf8'
    );
    expect(navbarSource).not.toContain('/api/driver/sessions');
  });

  it('onExplicitLogout clears client state without making network calls', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      onExplicitLogout();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
