import { connection } from "next/server";
import { assertStorageConfigured, usesPostgres } from "@/backend/server/db";
import { readFromPostgres, updatePostgres } from "@/backend/server/pg-store";
import { STOCK_LOG_READ_LIMIT, setStockHistoryActorReader } from "@/lib/inventory/stock-log";
import { actorUserId, currentActor } from "@/lib/inventory/actor";

setStockHistoryActorReader(() => {
  const actor = currentActor();
  return { actorKind: actor.kind, actorUserId: actorUserId(actor) };
});
import { resolveViewerSite, type ViewerSite } from "@/backend/server/site-context";
import {
  enqueueJsonWrite,
  ensureSiteDatabases,
  persistCatalog,
  readAllSiteDocuments,
  readAssembledSystem,
  readCatalogFile,
} from "@/backend/server/site-files";
import {
  filterUsersForViewer,
  mergeDivision,
  scopeSystem,
} from "@/lib/divisions";
import type { Division, InventorySystem } from "@/lib/inventory-schema";
import { reconcilePersistedAllocations } from "@/lib/allocation/persist";
import { ConflictError } from "@/backend/server/persist-errors";
import { nowIso } from "@/backend/server/helperUtils";
import { canAccessMultiSite } from "@/lib/sites/access";

function seesUnscopedLog(viewer: ViewerSite): boolean {
  if (!viewer.siteId) return true;
  return viewer.role === "manager" || (viewer.role != null && canAccessMultiSite(viewer.role));
}
import {
  commitWorkingCopy,
  mergeSite,
  openDivisionWorkingCopy,
  scopeToSite,
} from "@/lib/sites/database";
import {
  hydrateInventoryForDom,
  type DomSafeInventorySystem,
} from "@/lib/validation/dom-hydration";

export async function readFullSystem(): Promise<InventorySystem> {
  assertStorageConfigured();
  const system = usesPostgres()
    ? await readFromPostgres({ transactionLimit: null })
    : await readAssembledSystem();
  reconcilePersistedAllocations(system, nowIso());
  return system;
}

/**
 * Heal saved holds against every site in the division, then save when a row
 * changed. A one-site copy cannot tell a deleted line from a line that moved
 * to another site, so the catalog is not updated from that narrower view.
 */
async function readJsonDivision(division: Division): Promise<InventorySystem> {
  return enqueueJsonWrite(async () => {
    await ensureSiteDatabases();
    const catalog = await readCatalogFile();
    const working = openDivisionWorkingCopy(
      catalog,
      division,
      await readAllSiteDocuments(),
    );
    if (!reconcilePersistedAllocations(working, nowIso())) return working;
    const anchor = working.sites?.[0]?.id;
    if (!anchor) return working;
    const committed = commitWorkingCopy(catalog, working, division, anchor);
    await persistCatalog(committed.catalog, undefined, committed.sites);
    return working;
  });
}

async function readJsonScoped(viewer: ViewerSite): Promise<InventorySystem> {
  const divisionView = await readJsonDivision(viewer.division);
  const site = (divisionView.sites ?? []).find((entry) => entry.id === viewer.siteId);
  const view =
    viewer.siteId && site
      ? scopeToSite(divisionView, viewer.siteId, { includeUnscoped: seesUnscopedLog(viewer) })
      : divisionView;
  view.users = filterUsersForViewer(view.users, viewer.role);
  return scopedLogView(view, {
    division: viewer.division,
    siteId: viewer.siteId,
    includeUnscoped: seesUnscopedLog(viewer),
  });
}

function scopedLogView(
  system: InventorySystem,
  scope: { division: Division; siteId?: string | null; includeUnscoped: boolean },
): InventorySystem {
  const rows = system.transactions.filter((txn) => {
    if ((txn.division ?? "hyperscale") !== scope.division) return false;
    if (!scope.siteId) return true;
    if (txn.siteId === scope.siteId) return true;
    return scope.includeUnscoped && txn.siteId == null;
  });
  system.transactions = [...rows]
    .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))
    .slice(0, STOCK_LOG_READ_LIMIT);
  return system;
}

async function readScopedSystem(): Promise<InventorySystem> {
  assertStorageConfigured();
  const viewer = await resolveViewerSite();
  if (usesPostgres()) {
    const full = await readFromPostgres({
      division: viewer.division,
      siteId: viewer.siteId,
      includeUnscoped: seesUnscopedLog(viewer),
    });
    reconcilePersistedAllocations(full, nowIso());
    const scoped = viewer.siteId
      ? scopeToSite(scopeSystem(full, viewer.division), viewer.siteId, {
          includeUnscoped: seesUnscopedLog(viewer),
        })
      : scopeSystem(full, viewer.division);
    scoped.users = filterUsersForViewer(scoped.users, viewer.role);
    return scopedLogView(scoped, {
      division: viewer.division,
      siteId: viewer.siteId,
      includeUnscoped: seesUnscopedLog(viewer),
    });
  }
  return readJsonScoped(viewer);
}

export async function readMultiSiteSystem(): Promise<InventorySystem> {
  assertStorageConfigured();
  const viewer = await resolveViewerSite();
  if (!viewer.role || !canAccessMultiSite(viewer.role)) {
    throw new Error("You do not have permission to do that.");
  }
  if (usesPostgres()) {
    const full = await readFromPostgres({
      division: viewer.division,
      includeUnscoped: true,
    });
    reconcilePersistedAllocations(full, nowIso());
    const scoped = scopeSystem(full, viewer.division);
    scoped.users = filterUsersForViewer(scoped.users, viewer.role);
    return scopedLogView(scoped, { division: viewer.division, includeUnscoped: true });
  }
  const working = await readJsonDivision(viewer.division);
  working.users = filterUsersForViewer(working.users, viewer.role);
  return scopedLogView(working, { division: viewer.division, includeUnscoped: true });
}

export async function getSystem(): Promise<DomSafeInventorySystem> {
  await connection();
  return hydrateInventoryForDom(await readScopedSystem());
}

export async function readSystem(): Promise<InventorySystem> {
  return readScopedSystem();
}

/** Full scoped stock log for reports, exports, and audit views. */
export async function readFullLogSystem(): Promise<InventorySystem> {
  assertStorageConfigured();
  const viewer = await resolveViewerSite();
  if (usesPostgres()) {
    const full = await readFromPostgres({
      division: viewer.division,
      siteId: viewer.siteId,
      includeUnscoped: seesUnscopedLog(viewer),
      transactionLimit: null,
    });
    reconcilePersistedAllocations(full, nowIso());
    const scoped = viewer.siteId
      ? scopeToSite(scopeSystem(full, viewer.division), viewer.siteId, {
          includeUnscoped: seesUnscopedLog(viewer),
        })
      : scopeSystem(full, viewer.division);
    scoped.users = filterUsersForViewer(scoped.users, viewer.role);
    return scoped;
  }
  const divisionView = await readJsonDivision(viewer.division);
  const site = (divisionView.sites ?? []).find((entry) => entry.id === viewer.siteId);
  const view =
    viewer.siteId && site
      ? scopeToSite(divisionView, viewer.siteId, { includeUnscoped: seesUnscopedLog(viewer) })
      : divisionView;
  view.users = filterUsersForViewer(view.users, viewer.role);
  return view;
}

export async function getFullLogSystem(): Promise<DomSafeInventorySystem> {
  await connection();
  return hydrateInventoryForDom(await readFullLogSystem());
}

/** Every work site in the viewer's division, including transfer trailers between them. */
export async function readDivisionInventory(): Promise<InventorySystem> {
  assertStorageConfigured();
  const viewer = await resolveViewerSite();
  if (usesPostgres()) {
    const full = await readFromPostgres({
      division: viewer.division,
      includeUnscoped: true,
    });
    reconcilePersistedAllocations(full, nowIso());
    const scoped = scopeSystem(full, viewer.division);
    scoped.users = filterUsersForViewer(scoped.users, viewer.role);
    return scopedLogView(scoped, { division: viewer.division, includeUnscoped: true });
  }
  const working = await readJsonDivision(viewer.division);
  working.users = filterUsersForViewer(working.users, viewer.role);
  return scopedLogView(working, { division: viewer.division, includeUnscoped: true });
}

async function applyScoped<T>(
  full: InventorySystem,
  viewer: ViewerSite,
  mutator: (system: InventorySystem) => T | Promise<T>,
): Promise<T> {
  reconcilePersistedAllocations(full, nowIso());
  const divisionScoped = scopeSystem(full, viewer.division);
  const siteScoped = viewer.siteId
    ? scopeToSite(divisionScoped, viewer.siteId, { includeUnscoped: true })
    : divisionScoped;
  const result = await mutator(siteScoped);
  if (!viewer.siteId) {
    mergeDivision(full, siteScoped, viewer.division);
    return result;
  }
  const merged = mergeSite(divisionScoped, siteScoped, viewer.siteId);
  mergeDivision(full, merged, viewer.division);
  return result;
}

export async function updateSystem<T>(
  mutator: (system: InventorySystem) => T | Promise<T>,
): Promise<T> {
  assertStorageConfigured();
  const viewer = await resolveViewerSite();
  const { runWithSessionActor } = await import("@/backend/server/dal");
  if (usesPostgres()) {
    return runWithSessionActor(() =>
      updatePostgres((full) => applyScoped(full, viewer, mutator)),
    );
  }

  return runWithSessionActor(() => enqueueJsonWrite(async () => {
    await ensureSiteDatabases();
    const catalog = await readCatalogFile();
    const expectedVersion = catalog.storeVersion ?? 0;
    const divisionView = openDivisionWorkingCopy(
      catalog,
      viewer.division,
      await readAllSiteDocuments(),
    );
    reconcilePersistedAllocations(divisionView, nowIso());
    const site = (divisionView.sites ?? []).find((entry) => entry.id === viewer.siteId);
    if (!site) throw new Error("No work site is available.");
    const working = scopeToSite(divisionView, viewer.siteId, { includeUnscoped: true });
    const versions = new Map(
      working.inventoryItems.map((item) => [item.id, item.version ?? 1]),
    );
    const result = await mutator(working);
    for (const item of working.inventoryItems) {
      const loaded = versions.get(item.id);
      if (loaded != null && (item.version ?? loaded) !== loaded) {
        throw new ConflictError();
      }
      item.version = (loaded ?? 0) + 1;
    }
    const merged = mergeSite(divisionView, working, viewer.siteId);
    const committed = commitWorkingCopy(catalog, merged, viewer.division, site.id);
    committed.catalog.storeVersion = expectedVersion;
    await persistCatalog(committed.catalog, expectedVersion, committed.sites);
    return result;
  }));
}

export async function updateAcrossSites<T>(
  division: Division,
  mutator: (system: InventorySystem) => T | Promise<T>,
): Promise<T> {
  const { runWithSessionActor } = await import("@/backend/server/dal");
  if (usesPostgres()) {
    return runWithSessionActor(() =>
      updatePostgres(async (full) => {
        reconcilePersistedAllocations(full, nowIso());
        const scoped = scopeSystem(full, division);
        const result = await mutator(scoped);
        mergeDivision(full, scoped, division);
        return result;
      }),
    );
  }

  return runWithSessionActor(() => enqueueJsonWrite(async () => {
    await ensureSiteDatabases();
    const catalog = await readCatalogFile();
    const expectedVersion = catalog.storeVersion ?? 0;
    const working = openDivisionWorkingCopy(
      catalog,
      division,
      await readAllSiteDocuments(),
    );
    reconcilePersistedAllocations(working, nowIso());
    const anchor = working.sites[0]?.id;
    if (!anchor) throw new Error("No work site is available.");
    const result = await mutator(working);
    const committed = commitWorkingCopy(catalog, working, division, anchor);
    committed.catalog.storeVersion = expectedVersion;
    await persistCatalog(committed.catalog, expectedVersion, committed.sites);
    return result;
  }));
}
