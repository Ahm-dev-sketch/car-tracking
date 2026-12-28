'use client';

import { useState, type FormEvent } from 'react';
import { useSession } from 'next-auth/react';
import { Modal } from '@/components/ui/Modal';
import { Icon } from '@/components/ui/Icon';
import { Spinner } from '@/components/ui/Spinner';
import { useTranslation } from '@/components/providers/LanguageProvider';

interface ChangePasswordModalProps {
  isOpen: boolean;
  onClose: () => void;
}

type SettingsTab = 'profile' | 'password';

export function ChangePasswordModal({ isOpen, onClose }: ChangePasswordModalProps) {
  const { data: session } = useSession();
  const { t } = useTranslation();

  const [activeTab, setActiveTab] = useState<SettingsTab>('password');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const resetFormState = () => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setShowCurrent(false);
    setShowNew(false);
    setShowConfirm(false);
    setErrorMsg(null);
    setSuccessMsg(null);
    setActiveTab('password');
  };

  const handleClose = () => {
    if (isSubmitting) return;
    resetFormState();
    onClose();
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isSubmitting) return;

    setErrorMsg(null);
    setSuccessMsg(null);

    if (!currentPassword) {
      setErrorMsg(t.nav.passwordCurrentRequiredError);
      return;
    }
    if (newPassword.length < 8) {
      setErrorMsg(t.nav.passwordMinError);
      return;
    }
    if (newPassword === currentPassword) {
      setErrorMsg(t.nav.passwordSameError);
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorMsg(t.nav.passwordMismatchError);
      return;
    }

    setIsSubmitting(true);
    try {
      const response = await fetch('/api/me/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword,
          newPassword,
          confirmPassword,
        }),
      });

      const payload = (await response.json().catch(() => null)) as {
        data?: { changed?: boolean };
        error?: { code?: string; message?: string };
      } | null;

      if (!response.ok) {
        const code = payload?.error?.code;
        const translated =
          code && code in t.errorCodes
            ? t.errorCodes[code as keyof typeof t.errorCodes]
            : null;
        setErrorMsg(translated || payload?.error?.message || t.common.genericError);
        return;
      }

      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setShowCurrent(false);
      setShowNew(false);
      setShowConfirm(false);
      setSuccessMsg(t.nav.passwordSuccess);
    } catch {
      setErrorMsg(t.common.networkError);
    } finally {
      setIsSubmitting(false);
    }
  };

  const roleCode = session?.user?.role;
  const roleLabel =
    roleCode === 'ADMIN'
      ? t.nav.roles.ADMIN
      : roleCode === 'DRIVER'
      ? t.nav.roles.DRIVER
      : t.nav.roles.USER;

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title={t.nav.settingsTitle}
      description={t.nav.settingsDesc}
      maxWidth="md"
    >
      <div className="space-y-4">
        <div
          role="tablist"
          aria-label={t.nav.settingsTitle}
          className="grid grid-cols-2 gap-1 rounded-xl border border-slate-200 bg-slate-50 p-1 dark:border-[#334155] dark:bg-[#111827]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'profile'}
            onClick={() => {
              setActiveTab('profile');
              setErrorMsg(null);
            }}
            className={`inline-flex min-h-9 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-semibold transition-colors ${
              activeTab === 'profile'
                ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1e293b] dark:text-[#f8fafc]'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-[#f8fafc]'
            }`}
          >
            <Icon name="users" className="size-3.5 shrink-0" />
            <span className="truncate">{t.nav.settingsTabAccount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'password'}
            onClick={() => setActiveTab('password')}
            className={`inline-flex min-h-9 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-semibold transition-colors ${
              activeTab === 'password'
                ? 'bg-[#991B1B] text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-[#f8fafc]'
            }`}
          >
            <Icon name="lock" className="size-3.5 shrink-0" />
            <span className="truncate">{t.nav.settingsTabPassword}</span>
          </button>
        </div>

        {activeTab === 'profile' ? (
          <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-[#334155] dark:bg-[#111827]">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                {t.nav.settingsEmailLabel}
              </p>
              <p className="mt-0.5 break-all font-mono text-sm font-medium text-slate-900 dark:text-[#f8fafc]">
                {session?.user?.email || t.common.noDataDash}
              </p>
            </div>
            <div className="min-w-0 border-t border-slate-200/80 pt-3 dark:border-[#334155]">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                {t.nav.settingsRoleLabel}
              </p>
              <p className="mt-0.5 text-sm font-medium text-slate-900 dark:text-[#f8fafc]">
                {roleLabel}
              </p>
            </div>
            {session?.user?.department ? (
              <div className="min-w-0 border-t border-slate-200/80 pt-3 dark:border-[#334155]">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  {t.nav.settingsDeptLabel}
                </p>
                <p className="mt-0.5 break-words text-sm font-medium text-slate-900 dark:text-[#f8fafc]">
                  {session.user.department}
                </p>
              </div>
            ) : null}
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3.5" noValidate>
            {errorMsg && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-danger-200 bg-danger-50 px-3 py-2.5 text-xs font-medium text-danger-700"
              >
                <Icon name="alert" className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0 break-words">{errorMsg}</span>
              </div>
            )}

            {successMsg && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-xl border border-success-200 bg-success-50 px-3 py-2.5 text-xs font-medium text-success-700"
              >
                <Icon name="check" className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0 break-words">{successMsg}</span>
              </div>
            )}

            <div>
              <label
                htmlFor="settings-current-password"
                className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                {t.nav.currentPasswordLabel}
              </label>
              <div className="relative">
                <input
                  id="settings-current-password"
                  type={showCurrent ? 'text' : 'password'}
                  autoComplete="current-password"
                  required
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder={t.nav.currentPasswordPlaceholder}
                  className="min-h-11 w-full rounded-xl border border-slate-200 bg-white px-3.5 pr-11 text-sm text-slate-900 outline-none transition-colors placeholder:text-slate-400 focus:border-[#991B1B] focus:ring-2 focus:ring-[#991B1B]/15 dark:border-[#334155] dark:bg-[#0f172a] dark:text-[#f8fafc]"
                />
                <button
                  type="button"
                  onClick={() => setShowCurrent((prev) => !prev)}
                  aria-label={showCurrent ? t.nav.hidePasswordAria : t.nav.showPasswordAria}
                  className="absolute inset-y-0 right-0 inline-flex w-10 cursor-pointer items-center justify-center rounded-r-xl text-slate-500 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-[#f8fafc]"
                >
                  <Icon name={showCurrent ? 'eyeOff' : 'eye'} className="size-4" />
                </button>
              </div>
            </div>

            <div>
              <label
                htmlFor="settings-new-password"
                className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                {t.nav.newPasswordLabel}
              </label>
              <div className="relative">
                <input
                  id="settings-new-password"
                  type={showNew ? 'text' : 'password'}
                  autoComplete="new-password"
                  required
                  minLength={8}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder={t.nav.newPasswordPlaceholder}
                  className="min-h-11 w-full rounded-xl border border-slate-200 bg-white px-3.5 pr-11 text-sm text-slate-900 outline-none transition-colors placeholder:text-slate-400 focus:border-[#991B1B] focus:ring-2 focus:ring-[#991B1B]/15 dark:border-[#334155] dark:bg-[#0f172a] dark:text-[#f8fafc]"
                />
                <button
                  type="button"
                  onClick={() => setShowNew((prev) => !prev)}
                  aria-label={showNew ? t.nav.hidePasswordAria : t.nav.showPasswordAria}
                  className="absolute inset-y-0 right-0 inline-flex w-10 cursor-pointer items-center justify-center rounded-r-xl text-slate-500 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-[#f8fafc]"
                >
                  <Icon name={showNew ? 'eyeOff' : 'eye'} className="size-4" />
                </button>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                {t.nav.passwordHelperText}
              </p>
            </div>

            <div>
              <label
                htmlFor="settings-confirm-password"
                className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                {t.nav.confirmPasswordLabel}
              </label>
              <div className="relative">
                <input
                  id="settings-confirm-password"
                  type={showConfirm ? 'text' : 'password'}
                  autoComplete="new-password"
                  required
                  minLength={8}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder={t.nav.confirmPasswordPlaceholder}
                  className="min-h-11 w-full rounded-xl border border-slate-200 bg-white px-3.5 pr-11 text-sm text-slate-900 outline-none transition-colors placeholder:text-slate-400 focus:border-[#991B1B] focus:ring-2 focus:ring-[#991B1B]/15 dark:border-[#334155] dark:bg-[#0f172a] dark:text-[#f8fafc]"
                />
                <button
                  type="button"
                  onClick={() => setShowConfirm((prev) => !prev)}
                  aria-label={showConfirm ? t.nav.hidePasswordAria : t.nav.showPasswordAria}
                  className="absolute inset-y-0 right-0 inline-flex w-10 cursor-pointer items-center justify-center rounded-r-xl text-slate-500 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-[#f8fafc]"
                >
                  <Icon name={showConfirm ? 'eyeOff' : 'eye'} className="size-4" />
                </button>
              </div>
            </div>

            <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={handleClose}
                disabled={isSubmitting}
                className="inline-flex min-h-11 w-full cursor-pointer items-center justify-center rounded-xl border border-slate-200 bg-white px-4 text-sm font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60 sm:w-auto dark:border-[#334155] dark:bg-[#1e293b] dark:text-[#e2e8f0]"
              >
                {t.common.close}
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className="inline-flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-[#991B1B] px-4 text-sm font-semibold text-white transition-colors hover:bg-[#7f1d1d] disabled:cursor-not-allowed disabled:opacity-70 sm:w-auto"
              >
                {isSubmitting ? (
                  <>
                    <Spinner size="sm" className="text-white" />
                    <span>{t.nav.passwordSaving}</span>
                  </>
                ) : (
                  <>
                    <Icon name="lock" className="size-4" />
                    <span>{t.nav.passwordSubmit}</span>
                  </>
                )}
              </button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
