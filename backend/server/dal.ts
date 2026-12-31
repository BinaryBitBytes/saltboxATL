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
import { enterActor, runWithActor } from "@/lib/inventory/actor";

function bindUserActor(user: PublicUser): PublicUser {
  enterActor({ kind: "user", userId: user.id, displayName: user.name });
  return user;
}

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
  return bindUserActor(user);
}

export function runAsUser<T>(user: PublicUser, work: () => T): T {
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
  return bindUserActor(user);
}

export async function requireAnyPermission(
  permissions: readonly Permission[],
): Promise<PublicUser> {
  const user = await requireUser();
  if (!hasAnyPermission(user.role, permissions)) {
    redirect("/");
  }
  return bindUserActor(user);
}

export async function requireApiUser(): Promise<PublicUser> {
  const user = await getSessionUser();
  if (!user) {
    throw new ServiceError("Sign in required.", 401);
  }
  return bindUserActor(user);
}

export async function requireApiPermission(
  permission: Permission,
): Promise<PublicUser> {
  const user = await requireApiUser();
  if (!hasPermission(user.role, permission)) {
    throw new ServiceError("You do not have permission to do that.", 403);
  }
  return bindUserActor(user);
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
