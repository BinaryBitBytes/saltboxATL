import { AsyncLocalStorage } from "node:async_hooks";

export type InventoryActor =
  | { kind: "user"; userId: string; displayName: string }
  | { kind: "system"; displayName: string };

const storage = new AsyncLocalStorage<InventoryActor>();

export const SYSTEM_ACTOR: InventoryActor = {
  kind: "system",
  displayName: "system",
};

export function runWithActor<T>(actor: InventoryActor, work: () => T): T {
  return storage.run(actor, work);
}

/** Bind the actor to the rest of this request's async context. */
export function enterActor(actor: InventoryActor): void {
  storage.enterWith(actor);
}

export function currentActor(): InventoryActor {
  return storage.getStore() ?? SYSTEM_ACTOR;
}

export function actorUserId(actor: InventoryActor = currentActor()): string | null {
  return actor.kind === "user" ? actor.userId : null;
}
