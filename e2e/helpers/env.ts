import fs from 'node:fs';
import path from 'node:path';

let loaded = false;

function parseEnvFile(filePath: string, override = false): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (override || process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function loadE2eEnv(rootDir = process.cwd()): void {
  if (loaded) return;
  loaded = true;
  // Load .env.test.local without overwriting explicitly passed env vars (e.g. PLAYWRIGHT_BASE_URL).
  parseEnvFile(path.join(rootDir, '.env.test.local'), false);
}

export function readEnvFromFiles(key: string, rootDir = process.cwd()): string | undefined {
  if (process.env[key]) return process.env[key];
  for (const file of ['.env.test.local', '.env.local', '.env']) {
    const filePath = path.join(rootDir, file);
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIndex = line.indexOf('=');
      if (eqIndex <= 0) continue;
      const k = line.slice(0, eqIndex).trim();
      if (k !== key) continue;
      let val = line.slice(eqIndex + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (val) return val;
    }
  }
  return undefined;
}

export interface E2eCredentials {
  baseUrl: string;
  adminEmail: string;
  adminPassword: string;
  userEmail: string;
  userPassword: string;
  driverEmail: string;
  driverPassword: string;
  testPrefix: string;
  testHub: string;
}

export function getE2eConfig(): E2eCredentials {
  loadE2eEnv();
  const baseUrl = (process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const requireVar = (name: string): string => {
    const val = process.env[name]?.trim();
    if (!val) {
      throw new Error(`Missing required E2E environment variable: ${name} (check .env.test.local)`);
    }
    return val;
  };
  return {
    baseUrl,
    adminEmail: requireVar('E2E_ADMIN_EMAIL'),
    adminPassword: requireVar('E2E_ADMIN_PASSWORD'),
    userEmail: requireVar('E2E_USER_EMAIL'),
    userPassword: requireVar('E2E_USER_PASSWORD'),
    driverEmail: requireVar('E2E_DRIVER_EMAIL'),
    driverPassword: requireVar('E2E_DRIVER_PASSWORD'),
    testPrefix: (process.env.E2E_TEST_PREFIX || 'E2E-TEST-').trim(),
    testHub: (process.env.E2E_TEST_HUB || 'Halim').trim(),
  };
}

export function isLocalTarget(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}
