import React from 'react';
import { NavBar } from '@/components/layout/NavBar';
import { SkipLink } from '@/components/layout/SkipLink';
import { DriverBackgroundTracker } from '@/components/driver/DriverBackgroundTracker';

export default function DriverLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="app-shell flex flex-col">
      <SkipLink />
      <NavBar />
      <DriverBackgroundTracker />
      <main id="main-content" tabIndex={-1} className="app-main">
        {children}
      </main>
    </div>
  );
}
