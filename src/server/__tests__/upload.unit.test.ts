import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  user: vi.fn(),
  uploadFileToStorage: vi.fn(),
  getSignedStorageUrl: vi.fn(),
  readFile: vi.fn(),
}));

vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: { findUnique: mocks.user },
  },
}));
vi.mock('@/server/storage/service', () => ({
  uploadFileToStorage: mocks.uploadFileToStorage,
  getSignedStorageUrl: mocks.getSignedStorageUrl,
}));
vi.mock('fs/promises', () => ({
  readFile: mocks.readFile,
}));

import { POST } from '../../app/api/upload/route';
import { GET as GET_VEHICLE_IMAGE } from '../../app/api/upload/vehicles/[filename]/route';

describe('POST /api/upload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects unauthenticated requests with 401', async () => {
    mocks.auth.mockResolvedValue(null);

    const formData = new FormData();
    const req = new NextRequest('http://localhost:3000/api/upload', {
      method: 'POST',
      body: formData,
    });

    const res = await POST(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(401);
  });

  it('rejects non-admin users with 403', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'user-1' } });
    mocks.user.mockResolvedValue({
      id: 'user-1',
      name: 'User',
      email: 'user@test.com',
      isActive: true,
      role: { code: 'USER' },
    });

    const formData = new FormData();
    const req = new NextRequest('http://localhost:3000/api/upload', {
      method: 'POST',
      body: formData,
    });

    const res = await POST(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(403);
  });

  it('rejects request with missing file with 400', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'admin-1' } });
    mocks.user.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin',
      email: 'admin@test.com',
      isActive: true,
      role: { code: 'ADMIN' },
    });

    const formData = new FormData();
    const req = new NextRequest('http://localhost:3000/api/upload', {
      method: 'POST',
      body: formData,
    });

    const res = await POST(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error.code).toBe('FILE_REQUIRED');
  });

  it('rejects files larger than 5MB with 400 FILE_TOO_LARGE', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'admin-1' } });
    mocks.user.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin',
      email: 'admin@test.com',
      isActive: true,
      role: { code: 'ADMIN' },
    });

    // 5.5MB file
    const oversizedBlob = new Blob([new Uint8Array(5.5 * 1024 * 1024)], { type: 'image/jpeg' });
    const file = new File([oversizedBlob], 'huge.jpg', { type: 'image/jpeg' });

    const formData = new FormData();
    formData.append('file', file);

    const req = new NextRequest('http://localhost:3000/api/upload', {
      method: 'POST',
      body: formData,
    });

    const res = await POST(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error.code).toBe('FILE_TOO_LARGE');
  });

  it('rejects unsupported MIME types with 400 INVALID_FILE_TYPE', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'admin-1' } });
    mocks.user.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin',
      email: 'admin@test.com',
      isActive: true,
      role: { code: 'ADMIN' },
    });

    const textBlob = new Blob(['hello world'], { type: 'text/plain' });
    const file = new File([textBlob], 'sample.txt', { type: 'text/plain' });

    const formData = new FormData();
    formData.append('file', file);

    const req = new NextRequest('http://localhost:3000/api/upload', {
      method: 'POST',
      body: formData,
    });

    const res = await POST(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error.code).toBe('INVALID_FILE_TYPE');
  });

  it('successfully uploads valid image <= 5MB to Supabase Storage and returns proxy URL', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'admin-1' } });
    mocks.user.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin',
      email: 'admin@test.com',
      isActive: true,
      role: { code: 'ADMIN' },
    });
    mocks.uploadFileToStorage.mockImplementation(async ({ filename }: { filename: string }) => ({
      success: true,
      publicUrl: '',
      storagePath: filename,
      storageProvider: 'supabase',
      filename,
    }));

    const pngBytes = new Uint8Array(1024);
    pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const imgBlob = new Blob([pngBytes], { type: 'image/png' });
    const file = new File([imgBlob], 'car.png', { type: 'image/png' });

    const formData = new FormData();
    formData.append('file', file);

    const req = new NextRequest('http://localhost:3000/api/upload', {
      method: 'POST',
      body: formData,
    });

    const res = await POST(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.data.url).toMatch(/^\/api\/upload\/vehicles\/vehicle-\d+-[a-f0-9]+\.png$/);
    expect(json.data.storageProvider).toBe('supabase');
    expect(mocks.uploadFileToStorage).toHaveBeenCalledWith(
      expect.objectContaining({
        bucket: 'vehicles',
        contentType: 'image/png',
      })
    );
  });

  it('preserves local fallback URL when storageProvider is local', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'admin-1' } });
    mocks.user.mockResolvedValue({
      id: 'admin-1',
      name: 'Admin',
      email: 'admin@test.com',
      isActive: true,
      role: { code: 'ADMIN' },
    });
    mocks.uploadFileToStorage.mockImplementation(async ({ filename }: { filename: string }) => ({
      success: true,
      publicUrl: `/uploads/vehicles/${filename}`,
      storagePath: `/uploads/vehicles/${filename}`,
      storageProvider: 'local',
      filename,
    }));

    const pngBytes = new Uint8Array(256);
    pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const file = new File([pngBytes], 'car.png', { type: 'image/png' });
    const formData = new FormData();
    formData.append('file', file);

    const req = new NextRequest('http://localhost:3000/api/upload', {
      method: 'POST',
      body: formData,
    });

    const res = await POST(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.data.url).toMatch(/^\/uploads\/vehicles\/vehicle-\d+-[a-f0-9]+\.png$/);
  });

  it('serves vehicle images via GET /api/upload/vehicles/[filename] using signed storage URL', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'user-1' } });
    mocks.user.mockResolvedValue({
      id: 'user-1',
      name: 'User',
      email: 'user@test.com',
      isActive: true,
      role: { code: 'USER' },
    });
    mocks.getSignedStorageUrl.mockResolvedValue('https://example.supabase.co/signed/car.png');

    const req = new NextRequest('http://localhost:3000/api/upload/vehicles/vehicle-123.png');
    const res = await GET_VEHICLE_IMAGE(req, {
      params: Promise.resolve({ filename: 'vehicle-123.png' }),
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://example.supabase.co/signed/car.png');
  });

  it('rejects path traversal on GET /api/upload/vehicles/[filename] with 400', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'user-1' } });
    mocks.user.mockResolvedValue({
      id: 'user-1',
      name: 'User',
      email: 'user@test.com',
      isActive: true,
      role: { code: 'USER' },
    });

    const req = new NextRequest('http://localhost:3000/api/upload/vehicles/..%2Fsecret.png');
    const res = await GET_VEHICLE_IMAGE(req, {
      params: Promise.resolve({ filename: '../secret.png' }),
    });
    expect(res.status).toBe(400);
  });
});
