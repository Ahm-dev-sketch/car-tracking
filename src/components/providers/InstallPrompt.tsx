'use client';

import { useState, useEffect, useCallback } from 'react';
import { useSession } from 'next-auth/react';
import { Icon } from '@/components/ui/Icon';
import { useTranslation } from '@/components/providers/LanguageProvider';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

type StandaloneNavigator = Navigator & { standalone?: boolean };

export const INSTALL_DISMISS_STORAGE_KEY = 'fleettrack_install_dismissed_at';
export const IOS_DISMISS_STORAGE_KEY = 'fleettrack_ios_dismissed_at';
/** Persist "Later" / close dismissal for 7 days across sessions and page navigations. */
export const INSTALL_DISMISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Module-level global store so beforeinstallprompt event is NEVER lost across navigations
let globalDeferredPrompt: BeforeInstallPromptEvent | null = null;
const promptSubscribers = new Set<() => void>();

function notifySubscribers() {
  promptSubscribers.forEach((cb) => {
    try {
      cb();
    } catch {
      // ignore
    }
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    globalDeferredPrompt = event as BeforeInstallPromptEvent;
    // If browser fires beforeinstallprompt, the app is not currently installed (or was uninstalled).
    try {
      localStorage.removeItem('fleettrack_app_installed');
    } catch {
      // ignore
    }
    notifySubscribers();
  });

  window.addEventListener('appinstalled', () => {
    globalDeferredPrompt = null;
    try {
      localStorage.setItem('fleettrack_app_installed', '1');
    } catch {
      // ignore
    }
    notifySubscribers();
  });
}

export function isAppStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as StandaloneNavigator).standalone === true;

  if (isStandalone) {
    return true;
  }

  if (globalDeferredPrompt) {
    try {
      localStorage.removeItem('fleettrack_app_installed');
    } catch {
      // ignore
    }
    return false;
  }

  return false;
}

/**
 * Clears PWA install dismissal flags.
 * Only called on explicit user sign-out so a user's 7-day dismissal persists across
 * ordinary page navigation, reloads, and re-logins.
 */
export function resetInstallDismissal() {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(INSTALL_DISMISS_STORAGE_KEY);
    localStorage.removeItem(IOS_DISMISS_STORAGE_KEY);
    sessionStorage.removeItem(INSTALL_DISMISS_STORAGE_KEY);
    sessionStorage.removeItem(IOS_DISMISS_STORAGE_KEY);
    if (!window.matchMedia('(display-mode: standalone)').matches) {
      localStorage.removeItem('fleettrack_app_installed');
    }
    window.dispatchEvent(new CustomEvent('fleettrack:reset-install'));
  } catch {
    // ignore storage restrictions
  }
}

export function dismissInstallPrompt(nowMs = Date.now()): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(INSTALL_DISMISS_STORAGE_KEY, String(nowMs));
  } catch {
    // ignore storage restrictions
  }
}

export function dismissIosPrompt(nowMs = Date.now()): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(IOS_DISMISS_STORAGE_KEY, String(nowMs));
  } catch {
    // ignore storage restrictions
  }
}

function checkDismissedTimestamp(storageKey: string, nowMs = Date.now()): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return false;
    const dismissedAt = Number(raw);
    if (!Number.isFinite(dismissedAt) || dismissedAt <= 0) {
      localStorage.removeItem(storageKey);
      return false;
    }
    if (nowMs - dismissedAt >= INSTALL_DISMISS_TTL_MS) {
      localStorage.removeItem(storageKey);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isInstallDismissed(nowMs = Date.now()): boolean {
  return checkDismissedTimestamp(INSTALL_DISMISS_STORAGE_KEY, nowMs);
}

export function isIosDismissed(nowMs = Date.now()): boolean {
  return checkDismissedTimestamp(IOS_DISMISS_STORAGE_KEY, nowMs);
}

/**
 * Compact Floating Install Prompt Banner
 * Respects a 7-day localStorage dismissal across routes and sits cleanly above mobile bottom navigation.
 */
export function InstallPrompt() {
  const { t } = useTranslation();
  const [promptAvailable, setPromptAvailable] = useState(false);
  const [isDismissed, setIsDismissed] = useState(true);
  const [isInstalled, setIsInstalled] = useState(false);

  const checkState = useCallback(() => {
    setIsInstalled(isAppStandalone());
    setPromptAvailable(Boolean(globalDeferredPrompt));
    setIsDismissed(isInstallDismissed());
  }, []);

  useEffect(() => {
    const id = window.setTimeout(checkState, 0);
    return () => window.clearTimeout(id);
  }, [checkState]);

  useEffect(() => {
    promptSubscribers.add(checkState);

    const handleSync = () => {
      checkState();
    };

    window.addEventListener('fleettrack:reset-install', handleSync);
    window.addEventListener('storage', handleSync);

    return () => {
      promptSubscribers.delete(checkState);
      window.removeEventListener('fleettrack:reset-install', handleSync);
      window.removeEventListener('storage', handleSync);
    };
  }, [checkState]);

  const handleInstallClick = async () => {
    if (!globalDeferredPrompt) return;
    try {
      await globalDeferredPrompt.prompt();
      const choice = await globalDeferredPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        localStorage.setItem('fleettrack_app_installed', '1');
        setIsInstalled(true);
      }
    } catch {
      // Prompt could be revoked by browser
    } finally {
      globalDeferredPrompt = null;
      setPromptAvailable(false);
    }
  };

  const handleDismissLater = () => {
    dismissInstallPrompt();
    setIsDismissed(true);
  };

  if (isInstalled || !promptAvailable || isDismissed) return null;

  return (
    <aside
      className="install-toast overflow-hidden rounded-xl border border-slate-200 bg-white"
      aria-label={t.install.ariaLabel}
    >
      <div className="h-0.5 w-full bg-[#991B1B]" aria-hidden="true" />
      <div className="flex flex-wrap items-center gap-2.5 px-3 py-2.5 sm:flex-nowrap sm:px-3.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/icons/icon-192.png"
            alt="KCIC Fleet"
            width={32}
            height={32}
            className="size-8 shrink-0 rounded-lg shadow-xs"
          />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-xs font-semibold tracking-tight text-slate-900 sm:text-sm">
              {t.install.title}
            </h2>
            <p className="truncate text-[11px] font-medium text-slate-500">
              {t.install.description}
            </p>
          </div>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={handleInstallClick}
            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg bg-[#991B1B] px-2.5 text-[11px] font-semibold text-white whitespace-nowrap transition-colors hover:bg-brand-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          >
            <Icon name="download" className="size-3.5" />
            <span>{t.install.installNow}</span>
          </button>
          <button
            type="button"
            onClick={handleDismissLater}
            className="inline-flex h-8 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-600 whitespace-nowrap transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          >
            {t.install.laterLong}
          </button>
          <button
            type="button"
            onClick={handleDismissLater}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            aria-label={t.install.closeAria}
          >
            <Icon name="close" className="size-3.5" />
          </button>
        </div>
      </div>
    </aside>
  );
}

/**
 * iOS Safari Add to Home Screen Hint
 * Persists dismissal in localStorage for 7 days.
 */
export function IosInstallHint() {
  const { t } = useTranslation();
  const { status } = useSession();
  const [isIosEligible, setIsIosEligible] = useState(false);
  const [dismissed, setDismissed] = useState(true);

  useEffect(() => {
    const isIos =
      typeof navigator !== 'undefined' &&
      /iPad|iPhone|iPod/.test(navigator.userAgent) &&
      !('MSStream' in window);
    const standalone = isAppStandalone();
    const id = window.setTimeout(() => {
      setIsIosEligible(isIos && !standalone);
      setDismissed(isIosDismissed());
    }, 0);
    return () => window.clearTimeout(id);
  }, [status]);

  if (!isIosEligible || dismissed) return null;

  return (
    <aside
      className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3 text-sm"
      aria-label={t.install.iosAria}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/icons/apple-touch-icon.png"
          alt="KCIC Fleet"
          width={32}
          height={32}
          className="size-8 shrink-0 rounded-lg shadow-xs"
        />
        <div className="min-w-0 leading-snug">
          <p className="truncate text-xs font-semibold tracking-tight text-slate-900">{t.install.iosTitle}</p>
          <p className="truncate text-[11px] font-medium text-slate-500">
            {t.install.iosStepPrefix} <strong className="font-semibold text-slate-700">{t.install.iosStepShare}</strong> {t.install.iosStepMid}{' '}
            <strong className="font-semibold text-slate-700 underline decoration-brand-300 underline-offset-2">{t.install.iosStepAction}</strong>.
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={() => {
          setDismissed(true);
          dismissIosPrompt();
        }}
        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
        aria-label={t.install.iosDismissAria}
      >
        <Icon name="close" className="size-3.5" />
      </button>
    </aside>
  );
}
