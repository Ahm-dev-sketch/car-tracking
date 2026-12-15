'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { DataTable, Column } from '@/components/ui/DataTable';
import { Pagination } from '@/components/ui/Pagination';
import { Modal } from '@/components/ui/Modal';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { FormField } from '@/components/ui/FormField';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Icon } from '@/components/ui/Icon';
import { useTranslation } from '@/components/providers/LanguageProvider';
import { translateRole } from '@/lib/i18n';
import { KCIC_DEPARTMENTS } from '@/lib/departments';
import { readErrorMessage, safeJson } from '@/lib/fetch-json';

interface UserItem {
  id: string;
  name: string;
  email: string;
  phone: string;
  department?: string | null;
  isActive: boolean;
  role: {
    id: string;
    code: string;
    name: string;
  };
  createdAt: string;
}

interface RoleItem {
  id: string;
  code: string;
  name: string;
}

export default function AdminUsersPage() {
  const { locale, t, format } = useTranslation();
  const [users, setUsers] = useState<UserItem[]>([]);
  const [userSummary, setUserSummary] = useState<{
    totalAll: number;
    active: number;
    admin: number;
    driver: number;
    activeDepartmentPics: Array<{ id: string; name: string; email: string; department: string | null }>;
  } | null>(null);
  const [roles, setRoles] = useState<RoleItem[]>([]);
  const [totalRecords, setTotalRecords] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [apiError, setApiError] = useState<string | null>(null);

  // Create User Modal
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [formName, setFormName] = useState('');
  const [formEmail, setFormEmail] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formDepartment, setFormDepartment] = useState('');
  const [formAllowDuplicateDept, setFormAllowDuplicateDept] = useState(false);
  const [formPassword, setFormPassword] = useState('');
  const [formRoleId, setFormRoleId] = useState('');
  const [isSubmittingCreate, setIsSubmittingCreate] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Edit User / PIC Modal
  const [editingUser, setEditingUser] = useState<UserItem | null>(null);
  const [editName, setEditName] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editDepartment, setEditDepartment] = useState('');
  const [editRoleId, setEditRoleId] = useState('');
  const [editAllowDuplicateDept, setEditAllowDuplicateDept] = useState(false);
  const [isSubmittingEdit, setIsSubmittingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Reset Password Modal
  const [resettingUser, setResettingUser] = useState<UserItem | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [isSubmittingReset, setIsSubmittingReset] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  // Toggle Active State
  const [togglingUser, setTogglingUser] = useState<UserItem | null>(null);
  const [isToggling, setIsToggling] = useState(false);

  const searchRef = useRef('');
  useEffect(() => {
    searchRef.current = search;
  }, [search]);

  const fetchUsers = useCallback(async (targetPage = 1, explicitSearch?: string) => {
    setIsLoading(true);
    setApiError(null);
    try {
      const effectiveSearch = (explicitSearch ?? searchRef.current).trim();
      const params = new URLSearchParams({
        page: String(targetPage),
        limit: '10',
      });
      if (effectiveSearch) params.set('search', effectiveSearch);

      const res = await fetch(`/api/admin/users?${params.toString()}`);
      if (res.ok) {
        const json = await safeJson<{
          data?: UserItem[];
          summary?: {
            totalAll: number;
            active: number;
            admin: number;
            driver: number;
            activeDepartmentPics: Array<{ id: string; name: string; email: string; department: string | null }>;
          };
          pagination?: { total?: number; totalPages?: number };
        }>(res);
        const list: UserItem[] = json?.data || [];
        setUsers(list);
        setUserSummary(json?.summary ?? null);
        setTotalRecords(json?.pagination?.total ?? list.length);
        setTotalPages(json?.pagination?.totalPages ?? 1);
        setPage(targetPage);
      } else {
        setApiError(await readErrorMessage(res, t.adminPages.users.failedLoad));
      }
    } catch {
      setApiError(t.adminPages.users.networkLoadError);
    } finally {
      setIsLoading(false);
    }
  }, [t.adminPages.users.failedLoad, t.adminPages.users.networkLoadError]);

  const fetchRoles = useCallback(async () => {
    try {
      const res = await fetch('/api/roles');
      if (res.ok) {
        const json = await res.json();
        setRoles(json.data || []);
      }
    } catch {
      // fallback
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchUsers(1);
      void fetchRoles();
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchUsers, fetchRoles]);

  const handleOpenCreate = () => {
    setFormName('');
    setFormEmail('');
    setFormPhone('');
    setFormDepartment('');
    setFormAllowDuplicateDept(false);
    setFormPassword('');
    const userRoleDefault = roles.find((r) => r.code === 'USER')?.id || roles[0]?.id || '';
    setFormRoleId(userRoleDefault);
    setCreateError(null);
    setIsCreateOpen(true);
  };

  const handleOpenEdit = (u: UserItem) => {
    setEditingUser(u);
    setEditName(u.name);
    setEditPhone(u.phone);
    setEditDepartment(u.department || '');
    setEditRoleId(u.role.id);
    setEditAllowDuplicateDept(false);
    setEditError(null);
  };

  const findActiveDepartmentConflict = (
    deptValue: string,
    roleIdValue: string,
    excludeId?: string
  ): { id: string; name: string; email: string } | undefined => {
    const trimmed = deptValue.trim().toLowerCase();
    if (!trimmed) return undefined;
    const roleObj = roles.find((r) => r.id === roleIdValue);
    if (roleObj && roleObj.code !== 'USER') return undefined;
    if (userSummary?.activeDepartmentPics) {
      const globalMatch = userSummary.activeDepartmentPics.find(
        (u) => u.id !== excludeId && (u.department || '').trim().toLowerCase() === trimmed
      );
      if (globalMatch) return globalMatch;
    }
    return users.find(
      (u) =>
        u.id !== excludeId &&
        u.isActive &&
        u.role.code === 'USER' &&
        (u.department || '').trim().toLowerCase() === trimmed
    );
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmittingCreate(true);
    setCreateError(null);

    try {
      const res = await fetch('/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: formName.trim(),
          email: formEmail.trim().toLowerCase(),
          phone: formPhone.trim(),
          department: formDepartment.trim() || null,
          allowDuplicateDepartment: formAllowDuplicateDept,
          password: formPassword,
          roleId: formRoleId,
        }),
      });

      if (res.ok) {
        setIsCreateOpen(false);
        fetchUsers(1);
      } else {
        setCreateError(await readErrorMessage(res, t.common.genericError));
      }
    } catch {
      setCreateError(t.common.networkError);
    } finally {
      setIsSubmittingCreate(false);
    }
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setIsSubmittingEdit(true);
    setEditError(null);

    try {
      const res = await fetch(`/api/admin/users/${editingUser.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: editName.trim(),
          phone: editPhone.trim(),
          department: editDepartment.trim() || null,
          roleId: editRoleId,
          allowDuplicateDepartment: editAllowDuplicateDept,
        }),
      });

      if (res.ok) {
        setEditingUser(null);
        fetchUsers(page);
      } else {
        setEditError(await readErrorMessage(res, t.common.genericError));
      }
    } catch {
      setEditError(t.common.networkError);
    } finally {
      setIsSubmittingEdit(false);
    }
  };

  const handleResetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resettingUser || newPassword.length < 8) return;
    setIsSubmittingReset(true);
    setResetError(null);

    try {
      const res = await fetch(`/api/admin/users/${resettingUser.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: newPassword }),
      });

      if (res.ok) {
        setResettingUser(null);
        setNewPassword('');
      } else {
        setResetError(await readErrorMessage(res, t.adminPages.users.failedResetPassword));
      }
    } catch {
      setResetError(t.adminPages.users.networkResetPassword);
    } finally {
      setIsSubmittingReset(false);
    }
  };

  const handleToggleActiveConfirm = async () => {
    if (!togglingUser) return;
    setIsToggling(true);

    try {
      const res = await fetch(`/api/admin/users/${togglingUser.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: !togglingUser.isActive }),
      });

      if (res.ok) {
        setTogglingUser(null);
        fetchUsers(page);
      } else {
        setApiError(await readErrorMessage(res, t.adminPages.users.failedUpdateStatus));
      }
    } catch {
      setApiError(t.adminPages.users.networkUpdateStatus);
    } finally {
      setIsToggling(false);
    }
  };

  const columns: Column<UserItem>[] = [
    {
      header: t.adminPages.users.colUser,
      cell: (u) => (
        <div>
          <span className="font-medium text-slate-900">{u.name}</span>
          <span className="block text-xs text-slate-500">{u.email}</span>
        </div>
      ),
    },
    {
      header: t.adminPages.users.colDepartment,
      cell: (u) =>
        u.department ? (
          <div className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-800">
            <Icon name="building" className="size-3.5 shrink-0 text-[#991B1B]" />
            <span>{u.department}</span>
            {u.role.code === 'USER' && (
              <span className="rounded bg-brand-50 px-1 py-0.2 text-[9px] font-bold uppercase text-brand-700">
                {t.adminPages.users.picBadge}
              </span>
            )}
          </div>
        ) : (
          <span className="text-xs text-slate-400">{t.adminPages.users.noDepartment}</span>
        ),
    },
    {
      header: t.adminPages.users.colPhone,
      accessorKey: 'phone',
      cell: (u) => <span className="font-mono text-xs tabular-nums text-slate-700">{u.phone}</span>,
    },
    {
      header: t.adminPages.users.colRole,
      cell: (u) => {
        const color =
          u.role.code === 'ADMIN'
            ? 'border-brand-200 bg-brand-50 text-brand-700'
            : u.role.code === 'DRIVER'
            ? 'border-info-200 bg-info-100 text-info-700'
            : 'border-slate-200 bg-white text-slate-600';
        return (
          <span className={`inline-block rounded border px-2 py-0.5 text-xs font-medium ${color}`}>
            {translateRole(locale, u.role.code)}
          </span>
        );
      },
    },
    {
      header: t.adminPages.users.colStatus,
      cell: (u) => (
        <span
          className={`inline-block rounded border px-2 py-0.5 text-xs font-medium ${
            u.isActive
              ? 'border-success-200 bg-success-50 text-success-700'
              : 'border-slate-200 bg-slate-100 text-slate-500'
          }`}
        >
          {u.isActive ? t.adminPages.users.statusActiveBadge : t.adminPages.users.statusInactiveBadge}
        </span>
      ),
    },
    {
      header: t.adminPages.users.colActions,
      cell: (u) => (
        <div className="flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => handleOpenEdit(u)}
            className="cursor-pointer rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
          >
            {u.role.code === 'USER'
              ? t.adminPages.users.editPicBtn
              : t.adminPages.users.editUserBtn}
          </button>

          <button
            type="button"
            onClick={() => {
              setResettingUser(u);
              setNewPassword('');
              setResetError(null);
            }}
            className="cursor-pointer rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
          >
            {t.adminPages.users.resetPasswordBtn}
          </button>

          <button
            type="button"
            onClick={() => setTogglingUser(u)}
            className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
              u.isActive
                ? 'border-danger-200 bg-white text-danger-700 hover:bg-danger-50'
                : 'border-brand-200 bg-brand-50 text-brand-700 hover:bg-brand-100'
            }`}
          >
            {u.isActive ? t.adminPages.users.deactivateBtn : t.adminPages.users.activateBtn}
          </button>
        </div>
      ),
    },
  ];

  const activeCount = userSummary?.active ?? users.filter((u) => u.isActive).length;
  const adminCount = userSummary?.admin ?? users.filter((u) => u.role.code === 'ADMIN').length;
  const driverCount = userSummary?.driver ?? users.filter((u) => u.role.code === 'DRIVER').length;

  return (
    <div className="space-y-6">
      <div className="mb-7 flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">{t.adminPages.users.heading}</h1>
          <p className="mt-1 text-xs leading-relaxed text-slate-500">{t.adminPages.users.description}</p>
        </div>
        <button
          type="button"
          onClick={handleOpenCreate}
          className="button-primary inline-flex cursor-pointer items-center gap-1.5 self-start sm:self-auto"
        >
          <Icon name="plus" className="size-4" />
          <span>{t.adminPages.users.createUserBtn}</span>
        </button>
      </div>

      {/* Summary strip */}
      <div className="grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.users.statTotal}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-slate-900">{totalRecords}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.users.statActive}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-success-600">{activeCount}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.users.statAdmin}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-brand-600">{adminCount}</p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-medium uppercase tracking-wider text-slate-500">{t.adminPages.users.statDriver}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-slate-900">{driverCount}</p>
        </div>
      </div>

      {apiError && <ErrorBanner message={apiError} onDismiss={() => setApiError(null)} />}

      {/* Search */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <form onSubmit={(e) => { e.preventDefault(); fetchUsers(1); }} className="flex w-full gap-2 sm:w-96">
          <div className="relative flex-1">
            <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center">
              <Icon name="search" className="size-4 text-slate-400" />
            </span>
            <input
              type="text"
              placeholder={t.adminPages.users.searchPlaceholder}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="min-h-10 w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 text-xs font-medium text-slate-900 transition-colors focus:border-brand-500 focus:outline-none focus:ring-3 focus:ring-brand-500/15"
            />
          </div>
          <button type="submit" className="button-primary shrink-0 px-3 text-xs">
            {t.adminPages.users.searchBtn}
          </button>
        </form>
      </div>

      <DataTable
        columns={columns}
        data={users}
        isLoading={isLoading}
        emptyMessage={t.adminPages.users.emptyMessage}
      />

      <Pagination
        page={page}
        totalPages={totalPages}
        totalRecords={totalRecords}
        onPageChange={(p) => fetchUsers(p)}
      />

      {/* Create User Modal */}
      <Modal
        isOpen={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        title={t.adminPages.users.createModalTitle}
        maxWidth="md"
      >
        {createError && <ErrorBanner message={createError} className="mb-4" onDismiss={() => setCreateError(null)} />}

        <form onSubmit={handleCreateSubmit} className="space-y-4">
          <FormField label={t.adminPages.users.fullNameLabel} required>
            <input
              id="create-user-name"
              name="name"
              type="text"
              autoComplete="name"
              required
              placeholder={t.adminPages.users.namePlaceholder}
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
            />
          </FormField>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField label={t.adminPages.users.emailLabel} required>
              <input
                id="create-user-email"
                name="email"
                type="email"
                autoComplete="email"
                required
                placeholder={t.adminPages.users.emailPlaceholder}
                value={formEmail}
                onChange={(e) => setFormEmail(e.target.value)}
              />
            </FormField>

            <FormField label={t.adminPages.users.phoneLabel} required>
              <input
                id="create-user-phone"
                name="phone"
                type="tel"
                autoComplete="tel"
                required
                placeholder={t.adminPages.users.phonePlaceholder}
                value={formPhone}
                onChange={(e) => setFormPhone(e.target.value)}
                className="tabular-nums"
              />
            </FormField>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField label={t.adminPages.users.assignRoleLabel} required>
              <select
                id="create-user-role"
                name="roleId"
                required
                value={formRoleId}
                onChange={(e) => setFormRoleId(e.target.value)}
              >
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {translateRole(locale, r.code)} ({r.code})
                  </option>
                ))}
              </select>
            </FormField>

            <FormField label={t.adminPages.users.initialPasswordLabel} required hint={t.adminPages.users.passwordHint}>
              <input
                id="create-user-password"
                name="password"
                type="password"
                autoComplete="new-password"
                required
                minLength={8}
                value={formPassword}
                onChange={(e) => setFormPassword(e.target.value)}
              />
            </FormField>
          </div>

          <FormField label={t.adminPages.users.departmentLabel} hint={t.adminPages.users.departmentHint}>
            <input
              id="create-user-department"
              name="department"
              type="text"
              autoComplete="organization"
              list="kcic-departments-list"
              placeholder={t.adminPages.users.departmentPlaceholder}
              value={formDepartment}
              onChange={(e) => {
                setFormDepartment(e.target.value);
                setFormAllowDuplicateDept(false);
              }}
            />
          </FormField>

          {(() => {
            const conflict = findActiveDepartmentConflict(formDepartment, formRoleId);
            if (!conflict) return null;
            return (
              <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
                <div className="flex items-start gap-2">
                  <Icon name="alert" className="mt-0.5 size-4 shrink-0 text-amber-700" />
                  <p className="font-medium leading-snug">
                    {format(t.adminPages.users.duplicatePicWarning, {
                      dept: formDepartment.trim(),
                      name: conflict.name,
                      email: conflict.email,
                    })}
                  </p>
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-[11px] font-semibold">
                  <input
                    id="create-user-allow-dup-dept"
                    name="allowDuplicateDepartment"
                    type="checkbox"
                    checked={formAllowDuplicateDept}
                    onChange={(e) => setFormAllowDuplicateDept(e.target.checked)}
                    className="size-3.5 rounded border-amber-400 text-[#991B1B]"
                  />
                  <span>{t.adminPages.users.allowDuplicatePicLabel}</span>
                </label>
              </div>
            );
          })()}

          <div className="flex items-center justify-end gap-3 border-t border-slate-200 pt-3">
            <button
              type="button"
              disabled={isSubmittingCreate}
              onClick={() => setIsCreateOpen(false)}
              className="min-h-9 cursor-pointer rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
            >
              {t.common.cancel}
            </button>
            <button
              type="submit"
              disabled={isSubmittingCreate}
              className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-brand-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
            >
              {isSubmittingCreate && <Spinner size="sm" className="text-white" />}
              {t.adminPages.users.createUserBtn}
            </button>
          </div>
        </form>
      </Modal>

      {/* Edit User / Department PIC Modal */}
      <Modal
        isOpen={Boolean(editingUser)}
        onClose={() => setEditingUser(null)}
        title={editingUser ? format(editingUser.role.code === 'USER' ? t.adminPages.users.editPicModalTitle : t.adminPages.users.editUserModalTitle, { name: editingUser.name }) : ''}
        maxWidth="md"
      >
        {editError && <ErrorBanner message={editError} className="mb-4" onDismiss={() => setEditError(null)} />}

        <form onSubmit={handleEditSubmit} className="space-y-4">
          <FormField label={t.adminPages.users.fullNameLabel} required>
            <input
              id="edit-user-name"
              name="editName"
              type="text"
              autoComplete="name"
              required
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
            />
          </FormField>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField label={t.adminPages.users.phoneLabel} required>
              <input
                id="edit-user-phone"
                name="editPhone"
                type="tel"
                autoComplete="tel"
                required
                value={editPhone}
                onChange={(e) => setEditPhone(e.target.value)}
                className="tabular-nums"
              />
            </FormField>

            <FormField label={t.adminPages.users.assignRoleLabel} required>
              <select
                id="edit-user-role"
                name="editRoleId"
                required
                value={editRoleId}
                onChange={(e) => setEditRoleId(e.target.value)}
              >
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {translateRole(locale, r.code)} ({r.code})
                  </option>
                ))}
              </select>
            </FormField>
          </div>

          <FormField label={t.adminPages.users.departmentLabel} hint={t.adminPages.users.departmentHint}>
            <input
              id="edit-user-department"
              name="editDepartment"
              type="text"
              autoComplete="organization"
              list="kcic-departments-list"
              placeholder={t.adminPages.users.departmentPlaceholder}
              value={editDepartment}
              onChange={(e) => {
                setEditDepartment(e.target.value);
                setEditAllowDuplicateDept(false);
              }}
            />
          </FormField>

          {(() => {
            const conflict = findActiveDepartmentConflict(editDepartment, editRoleId, editingUser?.id);
            if (!conflict) return null;
            return (
              <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
                <div className="flex items-start gap-2">
                  <Icon name="alert" className="mt-0.5 size-4 shrink-0 text-amber-700" />
                  <p className="font-medium leading-snug">
                    {format(t.adminPages.users.duplicatePicWarning, {
                      dept: editDepartment.trim(),
                      name: conflict.name,
                      email: conflict.email,
                    })}
                  </p>
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-[11px] font-semibold">
                  <input
                    id="edit-user-allow-dup-dept"
                    name="editAllowDuplicateDepartment"
                    type="checkbox"
                    checked={editAllowDuplicateDept}
                    onChange={(e) => setEditAllowDuplicateDept(e.target.checked)}
                    className="size-3.5 rounded border-amber-400 text-[#991B1B]"
                  />
                  <span>{t.adminPages.users.allowDuplicatePicLabel}</span>
                </label>
              </div>
            );
          })()}

          <div className="flex items-center justify-end gap-3 border-t border-slate-200 pt-3">
            <button
              type="button"
              disabled={isSubmittingEdit}
              onClick={() => setEditingUser(null)}
              className="min-h-9 cursor-pointer rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
            >
              {t.common.cancel}
            </button>
            <button
              type="submit"
              disabled={isSubmittingEdit}
              className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-brand-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
            >
              {isSubmittingEdit && <Spinner size="sm" className="text-white" />}
              {t.adminPages.users.saveUserBtn}
            </button>
          </div>
        </form>
      </Modal>

      <datalist id="kcic-departments-list">
        {KCIC_DEPARTMENTS.map((dept) => (
          <option key={dept} value={dept} />
        ))}
      </datalist>

      {/* Reset Password Modal */}
      <Modal
        isOpen={Boolean(resettingUser)}
        onClose={() => setResettingUser(null)}
        title={t.adminPages.users.resetModalTitle}
        description={resettingUser ? format(t.adminPages.users.resetModalDesc, { name: resettingUser.name }) : ''}
        maxWidth="sm"
      >
        {resetError && <ErrorBanner message={resetError} className="mb-4" onDismiss={() => setResetError(null)} />}

        <form onSubmit={handleResetSubmit} className="space-y-4">
          <FormField label={t.adminPages.users.newPasswordLabel} required hint={t.adminPages.users.passwordHint}>
            <input
              type="password"
              required
              minLength={8}
              placeholder="••••••••"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
          </FormField>

          <div className="flex items-center justify-end gap-3 border-t border-slate-200 pt-3">
            <button
              type="button"
              disabled={isSubmittingReset}
              onClick={() => setResettingUser(null)}
              className="min-h-9 cursor-pointer rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50"
            >
              {t.common.cancel}
            </button>
            <button
              type="submit"
              disabled={isSubmittingReset || newPassword.length < 8}
              className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-brand-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
            >
              {isSubmittingReset && <Spinner size="sm" className="text-white" />}
              {t.adminPages.users.updatePasswordBtn}
            </button>
          </div>
        </form>
      </Modal>

      {/* Toggle Active Confirm Dialog */}
      <ConfirmDialog
        isOpen={Boolean(togglingUser)}
        onClose={() => setTogglingUser(null)}
        onConfirm={handleToggleActiveConfirm}
        title={togglingUser?.isActive ? t.adminPages.users.deactivateModalTitle : t.adminPages.users.activateModalTitle}
        message={format(t.adminPages.users.toggleModalDesc, { name: togglingUser?.name || '' })}
        confirmLabel={togglingUser?.isActive ? t.adminPages.users.deactivateBtn : t.adminPages.users.activateBtn}
        isDestructive={togglingUser?.isActive}
        isLoading={isToggling}
      />
    </div>
  );
}
