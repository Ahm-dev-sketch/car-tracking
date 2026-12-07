import { DefaultSession } from 'next-auth';

declare module 'next-auth' {
  interface Session {
    user: {
      id: string;
      role: string;
      phone?: string | null;
      department?: string | null;
    } & DefaultSession['user'];
  }

  interface User {
    id?: string;
    role?: string;
    phone?: string | null;
    department?: string | null;
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    userId?: string;
    role?: string;
    phone?: string | null;
    department?: string | null;
  }
}
