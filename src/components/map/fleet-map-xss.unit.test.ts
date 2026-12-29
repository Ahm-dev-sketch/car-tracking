import { describe, expect, it, vi } from 'vitest';

vi.mock('react-leaflet', () => ({
  MapContainer: () => null,
  TileLayer: () => null,
  Marker: () => null,
  Popup: () => null,
  Circle: () => null,
  Tooltip: () => null,
  Polyline: () => null,
  useMap: () => ({}),
}));

vi.mock('leaflet', () => ({
  default: {
    divIcon: (opts: unknown) => opts,
    latLngBounds: () => ({}),
  },
}));

import {
  buildEstimatedBadgeHtml,
  buildPointIconHtml,
  escapeHtml,
} from './FleetMap';

describe('FleetMap HTML escaping (stored XSS mitigation)', () => {
  it('escapes HTML metacharacters &, <, >, ", and single quote', () => {
    expect(escapeHtml(`<img src=x onerror="alert('1')">&`)).toBe(
      '&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;'
    );
  });

  it('escapes XSS payloads in pickup and destination point icon HTML', () => {
    const payload = '<img src=x onerror=alert(1)>';
    const pickupHtml = buildPointIconHtml('pickup', payload);
    const destHtml = buildPointIconHtml('destination', `Stasiun "Halim" 'A' ${payload}`);

    expect(pickupHtml).not.toContain('<img');
    expect(pickupHtml).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(destHtml).not.toContain('<img');
    expect(destHtml).toContain('&quot;Halim&quot; &#39;A&#39; &lt;img src=x onerror=alert(1)&gt;');
  });

  it('escapes XSS payloads in estimated accuracy badge title attribute', () => {
    const html = buildEstimatedBadgeHtml(150, `" onmouseover="alert(1)`);
    expect(html).not.toContain('" onmouseover="');
    expect(html).toContain('title="&quot; onmouseover=&quot;alert(1)"');
  });
});
