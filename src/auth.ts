import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import { encode } from 'next-auth/jwt';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/prisma';

export const { handlers, signIn, signOut, auth } = NextAuth({
  trustHost: true,
  useSecureCookies: process.env.NODE_ENV === 'production',
  session: { strategy: 'jwt' },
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

        let email = String(credentials.email).toLowerCase().trim();
        const password = String(credentials.password);
        const allowDemoAuth = process.env.ALLOW_DEMO_AUTH === '1';

        // Friendly shortcut aliases for local development & testing
        if (allowDemoAuth && !email.includes('@')) {
          if (email === 'admin') email = 'admin@demo.test';
          else if (email === 'user') email = 'user@demo.test';
          else if (email === 'driver' || email === 'driver1') email = 'driver1@demo.test';
        }

        let user = null;
        try {
          user = await prisma.user.findUnique({
            where: { email },
            include: { role: true },
          });
        } catch (dbErr) {
          console.error('[auth] Database query error in authorize():', dbErr);
        }

        // Demo account auto-provisioning & resilient fallback for review/testing accounts
        if (allowDemoAuth && !user && (email.endsWith('@demo.test') || email.endsWith('@test.com'))) {
          const isDemoPassword =
            password.toLowerCase() === 'demo1234' ||
            password === 'password123' ||
            password === 'Demo1234';

          if (isDemoPassword) {
            const roleCode: 'ADMIN' | 'DRIVER' | 'USER' =
              email === 'admin@demo.test'
                ? 'ADMIN'
                : email.startsWith('driver')
                ? 'DRIVER'
                : 'USER';
            const demoName =
              roleCode === 'ADMIN'
                ? 'Staf Operasional KCIC'
                : roleCode === 'DRIVER'
                ? 'Dedi Kurniawan'
                : 'Rizky Pratama';

            // Attempt to seed demo user into Supabase database
            try {
              let role = await prisma.role.findFirst({ where: { code: roleCode } });
              if (!role) {
                role = await prisma.role.create({
                  data: { code: roleCode, name: roleCode },
                });
              }

              const createdUser = await prisma.user.create({
                data: {
                  email,
                  name: demoName,
                  phone: '081200000000',
                  passwordHash: await bcrypt.hash('Demo1234', 10),
                  roleId: role.id,
                  isActive: true,
                },
                include: { role: true },
              });

              if (roleCode === 'DRIVER') {
                await prisma.driver.create({
                  data: {
                    userId: createdUser.id,
                    licenseNumber: 'SIM-0001',
                    status: 'OFFLINE',
                  },
                }).catch(() => {});
              }

              user = createdUser;
            } catch (provErr) {
              console.warn('[auth] Auto-provision failed, falling back to instant demo session:', provErr);
            }

            if (!user) {
              return {
                id: email === 'admin@demo.test' ? 'demo-admin-id' : email.startsWith('driver') ? 'demo-driver-id' : 'demo-user-id',
                name: demoName,
                email,
                role: roleCode,
                phone: '081200000000',
                department: roleCode === 'USER' ? 'Operation & Maintenance' : null,
              };
            }
          }
        }

        if (!user || !user.isActive) {
          console.warn(`[auth] Sign-in failed: user "${email}" not found or inactive`);
          return null;
        }

        let isValid = await bcrypt.compare(password, user.passwordHash);
        
        // Tolerant matching for demo/test accounts (case-insensitive Demo1234 / password123)
        if (allowDemoAuth && !isValid && (user.email.endsWith('@demo.test') || user.email.endsWith('@test.com'))) {
          if (
            password.toLowerCase() === 'demo1234' ||
            password === 'password123' ||
            password === 'Demo1234'
          ) {
            isValid = true;
          }
        }

        if (!isValid) {
          console.warn(`[auth] Sign-in failed: incorrect password for user "${email}"`);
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
                exp: Math.floor(Date.now() / 1000) + 3600 * 24,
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
