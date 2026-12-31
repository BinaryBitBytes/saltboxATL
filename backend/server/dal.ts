import "server-only";

import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ServiceError } from "@/backend/server/inventory-service";
import { readAccounts } from "@/backend/server/account-store";
import {
  hasAnyPermission,
  hasPermission,
  type Permission,
} from "@/lib/auth/permissions";
import { restoreSessionAccount } from "@/lib/auth/session-account";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/token";
import type { PublicUser } from "@/lib/inventory-schema";
import { runWithActor } from "@/lib/inventory/actor";

export { toPublicUser } from "@/lib/validation/user-security";

export const getSessionUser = cache(async (): Promise<PublicUser | null> => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const payload = verifySessionToken(token);
  if (!payload) return null;

  return restoreSessionAccount(payload.sub, readAccounts);
});

export async function requireUser(): Promise<PublicUser> {
  const user = await getSessionUser();
  if (!user) {
    redirect("/login");
  }
  return user;
}

export function runAsUser<T>(user: PublicUser, work: () => T): T {
  return runWithActor(
    { kind: "user", userId: user.id, displayName: user.name },
    work,
  );
}

/** Run work as the signed-in user, or as the system actor when no session is present. */
export async function runWithSessionActor<T>(work: () => Promise<T>): Promise<T> {
  let user: PublicUser | null = null;
  try {
    user = await getSessionUser();
  } catch {
    user = null;
  }
  if (!user) return work();
  return runWithActor(
    { kind: "user", userId: user.id, displayName: user.name },
    work,
  );
}

export async function requirePermission(
  permission: Permission,
): Promise<PublicUser> {
  const user = await requireUser();
  if (!hasPermission(user.role, permission)) {
    redirect("/");
  }
  return user;
}

export async function requireAnyPermission(
  permissions: readonly Permission[],
): Promise<PublicUser> {
  const user = await requireUser();
  if (!hasAnyPermission(user.role, permissions)) {
    redirect("/");
  }
  return user;
}

export async function requireApiUser(): Promise<PublicUser> {
  const user = await getSessionUser();
  if (!user) {
    throw new ServiceError("Sign in required.", 401);
  }
  return user;
}

export async function requireApiPermission(
  permission: Permission,
): Promise<PublicUser> {
  const user = await requireApiUser();
  if (!hasPermission(user.role, permission)) {
    throw new ServiceError("You do not have permission to do that.", 403);
  }
  return user;
}

export function withCreatedBy(
  rawData: unknown,
  user: PublicUser,
): Record<string, unknown> {
  const base =
    rawData && typeof rawData === "object" && !Array.isArray(rawData)
      ? (rawData as Record<string, unknown>)
      : {};
  return {
    ...base,
    createdBy: user.name,
    actorUserId: user.id,
    actorKind: "user",
    passwordHash: undefined,
    password: undefined,
  };
}
