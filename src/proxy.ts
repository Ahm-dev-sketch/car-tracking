import { getToken } from 'next-auth/jwt';
import { NextRequest, NextResponse } from 'next/server';

// Edge-safe auth gate: decodes the Auth.js JWT cookie with jose — MUST NOT import
// Prisma/pg/next-auth config here (Node-only deps break the edge runtime).
export default async function proxy(req: NextRequest) {
  // Production (HTTPS) stores the session in `__Secure-authjs.session-token`; without
  // this flag getToken looks for the unprefixed cookie name, never finds it, and
  // bounces every authenticated navigation back to /login.
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const isHttps = req.nextUrl.protocol === 'https:' || forwardedProto === 'https';
  const token = await getToken({
    req,
    secret: process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET,
    secureCookie: isHttps,
  });
  const isLoggedIn = Boolean(token?.sub);

  const { pathname } = req.nextUrl;
  const isProtected =
    pathname.startsWith('/admin') ||
    pathname.startsWith('/driver') ||
    pathname.startsWith('/user');

  if (isProtected && !isLoggedIn) {
    const loginUrl = new URL('/login', req.nextUrl.origin);
    loginUrl.searchParams.set('callbackUrl', pathname);
    return NextResponse.redirect(loginUrl);
  }

  if (isLoggedIn) {
    const role = typeof token?.role === 'string' ? token.role.toUpperCase() : 'USER';
    if (pathname.startsWith('/admin') && role !== 'ADMIN') {
      const target = role === 'DRIVER' ? '/driver' : '/user';
      return NextResponse.redirect(new URL(target, req.nextUrl.origin));
    }
    if (pathname.startsWith('/driver') && role !== 'DRIVER' && role !== 'ADMIN') {
      return NextResponse.redirect(new URL('/user', req.nextUrl.origin));
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/admin/:path*', '/driver/:path*', '/user/:path*'],
};