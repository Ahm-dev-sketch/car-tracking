import bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { ApiError } from '@/lib/errors';
import { invalidateCachePrefix } from '@/lib/server-cache';
import { logAuditEvent } from '@/server/audit';
import { assertDriverCanDeactivate } from '@/server/drivers/service';
import { normalizeDepartmentName } from '@/lib/departments';

export interface UserMutationContext {
  actorUserId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export interface CreateUserInput {
  email: string;
  name: string;
  phone: string;
  password: string;
  roleId: string;
  department?: string | null;
  allowDuplicateDepartment?: boolean;
}

export interface UpdateUserInput {
  name?: string;
  phone?: string;
  department?: string | null;
  roleId?: string;
  isActive?: boolean;
  password?: string;
  allowDuplicateDepartment?: boolean;
}

export interface UserQueryFilters {
  page?: number;
  limit?: number;
  search?: string;
}

const userPublicSelect = {
  id: true,
  email: true,
  name: true,
  phone: true,
  department: true,
  isActive: true,
  role: { select: { id: true, code: true, name: true } },
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

async function assertUniqueActiveDepartmentPic(params: {
  department: string | null;
  roleCode: string;
  isActive: boolean;
  excludeUserId?: string;
  allowDuplicate?: boolean;
}) {
  if (
    !params.department ||
    params.roleCode !== 'USER' ||
    !params.isActive ||
    params.allowDuplicate
  ) {
    return;
  }

  const existingPic = await prisma.user.findFirst({
    where: {
      ...(params.excludeUserId ? { id: { not: params.excludeUserId } } : {}),
      isActive: true,
      role: { code: 'USER' },
      department: { equals: params.department, mode: 'insensitive' },
    },
    select: { id: true, name: true, email: true, department: true },
  });

  if (existingPic) {
    throw new ApiError(
      409,
      'DEPARTMENT_PIC_EXISTS',
      `Departemen "${params.department}" sudah memiliki PIC aktif (${existingPic.name} — ${existingPic.email})`,
      { existingPic }
    );
  }
}

export async function createUser(
  input: CreateUserInput,
  ctx?: UserMutationContext
) {
  const email = input.email.toLowerCase().trim();

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    throw new ApiError(409, 'USER_EXISTS', 'A user with this email already exists');
  }

  const role = await prisma.role.findUnique({ where: { id: input.roleId } });
  if (!role) {
    throw new ApiError(400, 'INVALID_ROLE', 'The specified role does not exist');
  }

  const department = normalizeDepartmentName(input.department);
  await assertUniqueActiveDepartmentPic({
    department,
    roleCode: role.code,
    isActive: true,
    allowDuplicate: input.allowDuplicateDepartment,
  });

  const passwordHash = await bcrypt.hash(input.password, 10);

  const user = await prisma.user.create({
    data: {
      email,
      name: input.name,
      phone: input.phone,
      department,
      passwordHash,
      roleId: input.roleId,
    },
    select: userPublicSelect,
  });

  await logAuditEvent({
    actorUserId: ctx?.actorUserId,
    action: 'CREATE_USER',
    entityType: 'User',
    entityId: user.id,
    newValue: { email: user.email, role: user.role.code, department: user.department },
    ip: ctx?.ip,
    userAgent: ctx?.userAgent,
  });

  await Promise.all([
    invalidateCachePrefix('drivers'),
    invalidateCachePrefix('auth-user'),
  ]);

  return user;
}

export async function updateUser(
  id: string,
  input: UpdateUserInput,
  ctx?: UserMutationContext
) {
  const existing = await prisma.user.findUnique({
    where: { id },
    include: { role: true },
  });
  if (!existing) {
    throw new ApiError(404, 'NOT_FOUND', 'User not found');
  }

  if (input.isActive === false && ctx?.actorUserId && id === ctx.actorUserId) {
    throw new ApiError(409, 'CANNOT_DEACTIVATE_SELF', 'You cannot deactivate your own account');
  }

  let targetRoleCode = existing.role?.code ?? '';
  if (input.roleId && input.roleId !== existing.roleId) {
    const newRole = await prisma.role.findUnique({ where: { id: input.roleId } });
    if (!newRole) {
      throw new ApiError(400, 'INVALID_ROLE', 'The specified role does not exist');
    }
    targetRoleCode = newRole.code;
  }

  const nextDepartment =
    input.department !== undefined ? normalizeDepartmentName(input.department) : existing.department;
  const nextIsActive = input.isActive !== undefined ? input.isActive : existing.isActive;

  await assertUniqueActiveDepartmentPic({
    department: nextDepartment,
    roleCode: targetRoleCode,
    isActive: nextIsActive,
    excludeUserId: id,
    allowDuplicate: input.allowDuplicateDepartment,
  });

  const data: Prisma.UserUpdateInput = {};
  if (input.name !== undefined) {
    data.name = input.name.trim();
  }
  if (input.phone !== undefined) {
    data.phone = input.phone.trim();
  }
  if (input.department !== undefined) {
    data.department = nextDepartment;
  }
  if (input.roleId !== undefined) {
    data.role = { connect: { id: input.roleId } };
  }
  if (input.isActive !== undefined) {
    data.isActive = input.isActive;
  }
  if (input.password) {
    data.passwordHash = await bcrypt.hash(input.password, 10);
  }

  const user = await prisma.$transaction(async (tx) => {
    if (input.isActive === false) {
      const driver = await tx.driver.findUnique({ where: { userId: id } });
      if (driver) {
        await assertDriverCanDeactivate(tx, driver.id);
        await tx.driver.update({ where: { id: driver.id }, data: { status: 'OFFLINE' } });
      }
    }
    return tx.user.update({
      where: { id },
      data,
      select: userPublicSelect,
    });
  }, {
    maxWait: 15000,
    timeout: 20000,
  });

  await logAuditEvent({
    actorUserId: ctx?.actorUserId,
    action: 'UPDATE_USER',
    entityType: 'User',
    entityId: user.id,
    oldValue: {
      isActive: existing.isActive,
      department: existing.department,
      name: existing.name,
    },
    newValue: {
      isActive: user.isActive,
      department: user.department,
      name: user.name,
      passwordReset: Boolean(input.password),
    },
    ip: ctx?.ip,
    userAgent: ctx?.userAgent,
  });

  await Promise.all([
    invalidateCachePrefix('drivers'),
    invalidateCachePrefix('auth-user'),
  ]);

  return user;
}

export async function listUsers(filters: UserQueryFilters) {
  const page = Math.max(1, filters.page ?? 1);
  const limit = Math.max(1, Math.min(100, filters.limit ?? 10));
  const skip = (page - 1) * limit;

  const where: Prisma.UserWhereInput = {};
  if (filters.search) {
    const s = filters.search.trim();
    where.OR = [
      { name: { contains: s, mode: 'insensitive' } },
      { email: { contains: s, mode: 'insensitive' } },
      { department: { contains: s, mode: 'insensitive' } },
    ];
  }

  const [total, data, totalAllUsers, activeCount, adminCount, driverCount, activeDepartmentPics] =
    await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        select: userPublicSelect,
      }),
      prisma.user.count(),
      prisma.user.count({ where: { isActive: true } }),
      prisma.user.count({ where: { role: { code: 'ADMIN' } } }),
      prisma.user.count({ where: { role: { code: 'DRIVER' } } }),
      prisma.user.findMany({
        where: {
          isActive: true,
          role: { code: 'USER' },
          department: { not: null },
        },
        select: { id: true, name: true, email: true, department: true },
      }),
    ]);

  return {
    data,
    summary: {
      totalAll: totalAllUsers,
      active: activeCount,
      admin: adminCount,
      driver: driverCount,
      activeDepartmentPics,
    },
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export interface ChangeOwnPasswordInput {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export async function changeOwnPassword(
  userId: string,
  input: ChangeOwnPasswordInput,
  ctx?: UserMutationContext
): Promise<{ changed: true }> {
  if (!input.currentPassword || input.currentPassword.length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Current password is required');
  }
  if (!input.newPassword || input.newPassword.length < 8) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'New password must be at least 8 characters');
  }
  if (input.newPassword !== input.confirmPassword) {
    throw new ApiError(400, 'PASSWORD_CONFIRM_MISMATCH', 'Password confirmation does not match');
  }
  if (input.newPassword === input.currentPassword) {
    throw new ApiError(
      400,
      'SAME_AS_CURRENT_PASSWORD',
      'New password must be different from current password'
    );
  }

  const existing = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      isActive: true,
      passwordHash: true,
    },
  });

  if (!existing || !existing.isActive) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
  }

  const matchesCurrent = await bcrypt.compare(input.currentPassword, existing.passwordHash);
  if (!matchesCurrent) {
    throw new ApiError(400, 'INVALID_CURRENT_PASSWORD', 'Current password is incorrect');
  }

  const passwordHash = await bcrypt.hash(input.newPassword, 10);

  await prisma.user.update({
    where: { id: existing.id },
    data: { passwordHash },
  });

  await logAuditEvent({
    actorUserId: ctx?.actorUserId ?? existing.id,
    action: 'user.password_changed',
    entityType: 'User',
    entityId: existing.id,
    newValue: { email: existing.email },
    ip: ctx?.ip,
    userAgent: ctx?.userAgent,
  });

  return { changed: true };
}
