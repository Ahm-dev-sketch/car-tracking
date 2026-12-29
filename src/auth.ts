import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import { encode } from 'next-auth/jwt';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/prisma';

// Pre-computed bcrypt hash used for constant-time comparison when a user does not exist or is inactive
const DUMMY_PASSWORD_HASH = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8hX9d7qJ4Y5vQ5H9m3m8T1kN3e8i2O';

function maskEmailForLog(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  const visible = local.slice(0, 2);
  return `${visible}***@${domain}`;
}

export function resolveUseSecureCookies(): boolean {
  if (
    process.env.VERCEL === '1' ||
    process.env.VERCEL_ENV === 'production' ||
    process.env.VERCEL_ENV === 'preview'
  ) {
    return true;
  }
  const authUrl = (process.env.AUTH_URL || process.env.NEXTAUTH_URL || '').trim();
  if (authUrl) {
    return /^https:\/\//i.test(authUrl);
  }
  const publicAppUrl = (process.env.NEXT_PUBLIC_APP_URL || '').trim();
  if (publicAppUrl) {
    return /^https:\/\//i.test(publicAppUrl);
  }
  return process.env.NODE_ENV === 'production';
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  trustHost: true,
  useSecureCookies: resolveUseSecureCookies(),
  session: { strategy: 'jwt', maxAge: 60 * 60 * 12 },
  secret: process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET,
  providers: [
    Credentials({
      name: 'Credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) {
          return null;
        }

        const email = String(credentials.email).toLowerCase().trim();
        const password = String(credentials.password);

        let user = null;
        try {
          user = await prisma.user.findUnique({
            where: { email },
            include: { role: true },
          });
        } catch (dbErr) {
          console.error('[auth] Database query error in authorize():', dbErr);
        }

        if (!user || !user.isActive) {
          await bcrypt.compare(password, DUMMY_PASSWORD_HASH).catch(() => false);
          console.warn(`[auth] Sign-in failed: account "${maskEmailForLog(email)}" not found or inactive`);
          return null;
        }

        const isValid = await bcrypt.compare(password, user.passwordHash);
        if (!isValid) {
          console.warn(`[auth] Sign-in failed: incorrect credentials for "${maskEmailForLog(email)}"`);
          return null;
        }

        return {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role?.code || 'USER',
          phone: user.phone,
          department: user.department ?? null,
        };
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.userId = user.id;
        token.role = (user as { role?: string }).role;
        token.phone = (user as { phone?: string | null }).phone ?? null;
        token.department = (user as { department?: string | null }).department ?? null;
      }
      return token;
    },
    async session({ session, token }) {
      if (token && session.user) {
        session.user.id = (token.userId as string) ?? (token.sub as string);
        session.user.role = token.role as string;
        session.user.phone = (token.phone as string | null | undefined) ?? null;
        session.user.department = (token.department as string | null | undefined) ?? null;
        const authSecret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
        if (authSecret) {
          try {
            (session as unknown as { token?: string }).token = await encode({
              token: {
                userId: session.user.id,
                sub: session.user.id,
                role: session.user.role,
                purpose: 'realtime',
                exp: Math.floor(Date.now() / 1000) + 3600 * 12,
              },
              secret: authSecret,
              salt: 'authjs.session-token',
            });
          } catch {
            // Non-fatal if token encoding fails
          }
        }
      }
      return session;
    },
  },
  pages: {
    signIn: '/login',
  },
});