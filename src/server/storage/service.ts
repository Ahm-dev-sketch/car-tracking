import { createClient, SupabaseClient } from '@supabase/supabase-js';
import path from 'path';
import crypto from 'crypto';
import { mkdir, readFile, writeFile } from 'fs/promises';

export interface UploadFileOptions {
  bucket: string;
  folder?: string;
  filename?: string;
  buffer: Buffer;
  contentType: string;
  originalName: string;
}

export interface StorageUploadResult {
  success: boolean;
  publicUrl: string;
  storagePath: string;
  storageProvider: 'supabase' | 'local';
  filename: string;
  error?: string;
}

/**
 * Returns an authenticated Supabase client for storage operations.
 * Prioritizes SUPABASE_SERVICE_ROLE_KEY to bypass RLS policies and allow bucket creation.
 */
export function getStorageSupabaseClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || '';

  if (!url || !key || url === 'https://placeholder.supabase.co') {
    return null;
  }

  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

const PRIVATE_BUCKETS = new Set(['nota-dinas', 'trip-evidence']);

function getPrivateLocalRoot(bucket: string): string {
  return path.resolve(process.cwd(), '.private-uploads', bucket);
}

/**
 * Uploads a file to Supabase Storage with graceful auto-bucket creation,
 * private local filesystem fallback in non-serverless environments, and detailed error messages.
 */
async function saveLocally(bucket: string, finalFilename: string, buffer: Buffer): Promise<StorageUploadResult> {
  const safeName = path.basename(finalFilename);
  const targetDir = PRIVATE_BUCKETS.has(bucket)
    ? getPrivateLocalRoot(bucket)
    : path.resolve(process.cwd(), 'public', 'uploads', bucket);
  await mkdir(targetDir, { recursive: true });
  await writeFile(path.join(targetDir, safeName), buffer);
  const localPath = `/uploads/${bucket}/${safeName}`;
  return {
    success: true,
    publicUrl: localPath,
    storagePath: localPath,
    storageProvider: 'local',
    filename: safeName,
  };
}

/**
 * Safely reads a locally-stored private upload (`.private-uploads/<bucket>/<file>` with legacy fallback
 * to `public/uploads/<bucket>/<file>`) after strict filename sanitization to prevent path traversal.
 */
export async function readLocalPrivateFile(
  bucket: string,
  storedRef: string
): Promise<{ buffer: Buffer; ext: string } | null> {
  if (!storedRef || storedRef.includes('..') || storedRef.includes('\\')) {
    return null;
  }
  const safeName = path.basename(storedRef);
  if (!safeName || safeName === '.' || safeName === '..') {
    return null;
  }

  const candidateDirs = [
    getPrivateLocalRoot(bucket),
    path.resolve(process.cwd(), 'public', 'uploads', bucket),
  ];

  for (const dir of candidateDirs) {
    const resolvedPath = path.resolve(dir, safeName);
    if (!resolvedPath.startsWith(dir + path.sep)) {
      continue;
    }
    try {
      const buffer = await readFile(resolvedPath);
      return { buffer, ext: path.extname(safeName).toLowerCase() };
    } catch {
      // Try next directory
    }
  }
  return null;
}

export async function uploadFileToStorage(
  options: UploadFileOptions
): Promise<StorageUploadResult> {
  const { bucket, folder, filename, buffer, contentType, originalName } = options;

  const extFromName = path.extname(originalName).toLowerCase();
  const safeBase = originalName
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 30);
  const randomSuffix = crypto.randomBytes(6).toString('hex');
  const finalFilename =
    filename || `${safeBase}-${Date.now()}-${randomSuffix}${extFromName}`;
  const storagePath = folder ? `${folder}/${finalFilename}` : finalFilename;

  const supabase = getStorageSupabaseClient();

  if (supabase) {
    try {
      let uploadRes = await supabase.storage
        .from(bucket)
        .upload(storagePath, buffer, {
          contentType,
          upsert: true,
        });

      // Handle missing bucket
      const isNoSuchBucket =
        Boolean(uploadRes.error) &&
        (uploadRes.error?.message?.toLowerCase().includes('bucket not found') ||
          (uploadRes.error as { statusCode?: string; status?: number })?.statusCode === '404' ||
          (uploadRes.error as { statusCode?: string; status?: number })?.status === 404 ||
          (uploadRes.error as { code?: string })?.code === 'NoSuchBucket');

      if (isNoSuchBucket) {
        try {
          const createBucketRes = await supabase.storage.createBucket(bucket, {
            public: false,
            fileSizeLimit: 10 * 1024 * 1024,
            allowedMimeTypes: [
              'application/pdf',
              'image/jpeg',
              'image/png',
              'image/webp',
              'image/jpg',
            ],
          });

          if (!createBucketRes.error) {
            uploadRes = await supabase.storage
              .from(bucket)
              .upload(storagePath, buffer, {
                contentType,
                upsert: true,
              });
          } else {
            console.warn(
              `[Storage Service] Could not auto-create bucket "${bucket}":`,
              createBucketRes.error.message
            );
          }
        } catch (createErr) {
          console.warn(`[Storage Service] Exception auto-creating bucket "${bucket}":`, createErr);
        }
      }

      if (!uploadRes.error) {
        return {
          success: true,
          publicUrl: '',
          storagePath,
          storageProvider: 'supabase',
          filename: finalFilename,
        };
      }

      console.error(
        `[Storage Service] Supabase upload to "${bucket}" failed:`,
        uploadRes.error
      );

      // In non-serverless environments (local dev), try local filesystem fallback
      if (!process.env.VERCEL) {
        try {
          return await saveLocally(bucket, finalFilename, buffer);
        } catch (localErr) {
          console.error('[Storage Service] Local fallback failed:', localErr);
        }
      }

      const visibilityLabel = PRIVATE_BUCKETS.has(bucket) ? 'Private' : 'Private';
      const errorMessage = isNoSuchBucket
        ? `Bucket Supabase Storage "${bucket}" belum tersedia. Silakan buat bucket "${bucket}" (${visibilityLabel}) di Supabase Dashboard (Storage > New Bucket), atau atur SUPABASE_SERVICE_ROLE_KEY di Environment Variables Vercel.`
        : `Gagal mengunggah file ke Supabase Storage (Bucket: "${bucket}"): ${uploadRes.error.message}. Pastikan izin Storage (RLS Policy) mengizinkan upload atau tambahkan SUPABASE_SERVICE_ROLE_KEY di Environment Variables.`;

      return {
        success: false,
        publicUrl: '',
        storagePath: '',
        storageProvider: 'supabase',
        filename: finalFilename,
        error: errorMessage,
      };
    } catch (supabaseEx: unknown) {
      console.error('[Storage Service] Unexpected Supabase Storage exception:', supabaseEx);
    }
  }

  // Fallback to local filesystem if Supabase client could not be initialized
  if (!process.env.VERCEL) {
    try {
      return await saveLocally(bucket, finalFilename, buffer);
    } catch (fsErr: unknown) {
      const msg = fsErr instanceof Error ? fsErr.message : 'Unknown filesystem error';
      return {
        success: false,
        publicUrl: '',
        storagePath: '',
        storageProvider: 'local',
        filename: finalFilename,
        error: `Sistem penyimpanan lokal gagal (${msg}) dan Supabase Storage belum dikonfigurasi.`,
      };
    }
  }

  return {
    success: false,
    publicUrl: '',
    storagePath: '',
    storageProvider: 'supabase',
    filename: finalFilename,
    error:
      'Kredensial Supabase Storage (NEXT_PUBLIC_SUPABASE_URL & SUPABASE_SERVICE_ROLE_KEY) belum diset dan sistem file serverless bersifat read-only. Silakan konfigurasikan Environment Variables di Vercel.',
  };
}

/**
 * Returns a short-lived signed URL for a private Supabase Storage object,
 * or null when the client cannot be initialized or signing fails.
 */
export async function getSignedStorageUrl(
  bucket: string,
  path: string,
  expiresInSeconds = 60
): Promise<string | null> {
  const supabase = getStorageSupabaseClient();
  if (!supabase) return null;
  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrl(path, expiresInSeconds);
  if (error || !data?.signedUrl) return null;
  return data.signedUrl;
}

