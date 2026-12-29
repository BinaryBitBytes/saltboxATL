import { describe, it, beforeEach, afterEach } from "mocha";
import { expect } from "chai";
import { DEMO_ACCOUNTS } from "@/lib/auth/demo-accounts";
import {
  demoUsersDisabled,
  ensureDemoUsers,
  resetDemoPasswordCheckForTests,
} from "@/backend/server/seed";
import type { InventorySystem } from "@/lib/inventory-schema";

describe("demo accounts stay active for rapid testing", () => {
  const previous = process.env.SALTBOX_DISABLE_DEMO_USERS;

  beforeEach(() => {
    resetDemoPasswordCheckForTests();
    delete process.env.SALTBOX_DISABLE_DEMO_USERS;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.SALTBOX_DISABLE_DEMO_USERS;
    else process.env.SALTBOX_DISABLE_DEMO_USERS = previous;
    resetDemoPasswordCheckForTests();
  });

  it("seeds demo accounts by default", async () => {
    expect(demoUsersDisabled()).to.equal(false);
    const system = { users: [] } as unknown as InventorySystem;
    const changed = await ensureDemoUsers(system);
    expect(changed).to.equal(true);
    expect(system.users).to.have.length(DEMO_ACCOUNTS.length);
  });

  it("skips demo seeding when SALTBOX_DISABLE_DEMO_USERS=true", async () => {
    process.env.SALTBOX_DISABLE_DEMO_USERS = "true";
    expect(demoUsersDisabled()).to.equal(true);
    const system = { users: [] } as unknown as InventorySystem;
    const changed = await ensureDemoUsers(system);
    expect(changed).to.equal(false);
    expect(system.users).to.have.length(0);
  });
});
