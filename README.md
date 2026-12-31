This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Authentication

Saltbox uses credential login with httpOnly session cookies. Roles:

| Role | Access |
| --- | --- |
| **User** | Dashboard, on-hand inventory, the transaction log, and placing orders |
| **Associate** | Warehouse execution: receiving, putaway, cubing, shipping, and order fulfillment, plus a read-only inbound forecast |
| **3PL** | Same warehouse execution as an associate, without cubing, placing customer orders, adjusting inventory, or changing buyer POs and job IDs |
| **Coordinator** | Upload buyer purchase orders (vendor, carrier, project, and expected lines) for inbound forecasting |
| **Project Manager** | On-hand inventory, job IDs, and multi-site inventory insight, transfers, and logistical flow |
| **Product Developer** | Multi-site inventory insight, site-to-site transfers, and logistical flow |
| **Logistics Coordinator** | Inbound forecast plus multi-site inventory insight, transfers, and logistical flow |
| **IT Admin** | Users, locations, and multi-site inventory insight, transfers, and logistical flow |
| **Superintendent** | Inventory, the stock log, inbound forecast, and multi-site insight, transfers, and logistical flow |
| **Driver** | Manifest and pack list for a load, delivery scans, proof photos, and delivery notes |
| **Manager** | Every warehouse process, including adjustments, locations, and user admin. This is the admin who can switch between both division inventories. Inventory stays inside the manager's work site |
| **Security Associate** | Same warehouse execution as an associate, limited to the Security division inventory |
| **Security Manager** | Same processes as a manager, limited to the Security division inventory and Security logins |

Divisions keep inventory in separate rows:

| Division | Name | Who sees it |
| --- | --- | --- |
| **Division_1** | Hyperscale | Existing Hyperscale roles, and the admin manager when that division is selected |
| **Division_2** | Security | Security associate, Security manager, and the admin manager when that division is selected |

The manager uses the division menu in the header to change which division inventory is on screen. Every other login stays in its own division, even if a division cookie is present.

Each work site keeps its inventory in a separate database. The active site is shown at the top right of the header. Product Developers, Logistics Coordinators, IT Admins, Superintendents, and Project Managers can open that label and switch work sites. They can also open **Sites** for overall inventory insight, site-to-site transfer orders, and logistical-flow optimization. Every other role stays on its home site and cannot read another site's stock.

Warehouse bins hang from that site in this order: site, building, zone, aisle, bay, location.

Demo accounts (password `saltbox123`) are seeded on first boot:

- `manager@saltbox.local`
- `associate@saltbox.local`
- `user@saltbox.local`
- `coordinator@saltbox.local`
- `threepl@saltbox.local`
- `project@saltbox.local`
- `developer@saltbox.local`
- `logistics@saltbox.local`
- `itadmin@saltbox.local`
- `superintendent@saltbox.local`
- `driver@saltbox.local`
- `security@saltbox.local`
- `secmanager@saltbox.local`

Set `SESSION_SECRET` in production. If it is missing, the app writes a generated secret to `data/.session-secret`.

## PostgreSQL

Warehouse data (rooms, locations, on-hand items, orders, stock log, users, and photo metadata) is stored in PostgreSQL when `DATABASE_URL` is set. Photo image files stay under `data/photos/` unless object storage is configured.

```bash
docker compose up -d postgres
cp .env.example .env
npm run db:migrate
npm run dev
```

Use the pooled Neon URL for `DATABASE_URL` and the direct URL for `DATABASE_URL_UNPOOLED`. `npm run db:migrate` prefers the unpooled URL. Without `DATABASE_URL`, the app keeps using `data/inventory.json`. The first PostgreSQL boot imports that JSON file if it exists, otherwise it seeds demo rooms, bins, and accounts. Demo accounts stay active unless `SALTBOX_DISABLE_DEMO_USERS=true`.

Set `SALTBOX_REQUIRE_POSTGRES=true` in production so a missing or unreachable database fails closed. Leave it unset for local JSON mode, `npm run build`, and `next start` without Postgres.

When `SALTBOX_REQUIRE_POSTGRES=true`, the app does not apply pending migrations on boot. Run `npm run db:migrate` during the deploy window. Set `SALTBOX_AUTO_MIGRATE=true` only if this environment should migrate itself. `SALTBOX_AUTO_MIGRATE=false` always disables runtime migration. If migrations are pending and runtime migration is off, `GET /api/health` returns HTTP 503. The response does not list migration ids. The server log names them.

Before production, connect the app as a role that does not own `inventory_transactions`. The table owner can disable the append-only triggers. Run this as the owner, then point `DATABASE_URL` at `saltbox_app`:

```sql
CREATE ROLE saltbox_app LOGIN PASSWORD 'replace-me';
GRANT CONNECT ON DATABASE saltbox TO saltbox_app;
GRANT USAGE ON SCHEMA public TO saltbox_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO saltbox_app;
REVOKE UPDATE, DELETE, TRUNCATE ON inventory_transactions FROM saltbox_app;
GRANT SELECT, INSERT ON inventory_transactions TO saltbox_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON inventory_items_duplicate_archive FROM saltbox_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON inventory_duplicate_merge_log FROM saltbox_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON inventory_transaction_balance_quarantine FROM saltbox_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON schema_migrations FROM saltbox_app;
REVOKE DELETE, TRUNCATE ON inventory_json_quarantine FROM saltbox_app;
GRANT SELECT, INSERT, UPDATE ON inventory_json_quarantine TO saltbox_app;
GRANT SELECT ON inventory_items_duplicate_archive, inventory_duplicate_merge_log, inventory_transaction_balance_quarantine, schema_migrations TO saltbox_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO saltbox_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO saltbox_app;
```

Keep `DATABASE_URL_UNPOOLED` on the owner role for `npm run db:migrate`. Set `SALTBOX_REQUIRE_APP_DB_ROLE=true` to refuse startup when `current_user` owns `inventory_transactions`. Without that flag, production and `SALTBOX_REQUIRE_POSTGRES=true` log a warning.

A log row keeps `site_id` with a foreign key that refuses site deletion. The stock log is append-only, so the database cannot clear that reference when a site is removed. Transaction `inventory_item_id`, `location_id`, and `destination_location_id` have no foreign keys because historical rows can name deleted items and locations, and the append-only triggers cannot null those columns.

Before migrating, check the Neon branch for inventory rows that exist only in `site_databases.payload`. Reads now use the normalized tables, so a JSON-only row that is not a duplicate of a live row is not loaded. `npm run harness:audit` query 6h reports the quantity delta from folding table duplicates and site-JSON-only duplicates into the keeper. Approve that delta before migrating. A rehearsal sample moved the on-hand total from 110 to 119.

Rollback restores the pre-migration `pg_dump` into an empty database. Do not run `pg_restore --clean --if-exists`.

CI runs `npm audit --omit=dev --audit-level=high`. That gate fails only on high or critical production advisories. Follow-up: the 3 moderate advisories currently reported through `shadcn` (`postcss-selector-parser`, `minimatch`, and `@isaacs/nonrecursive-glob-match`) are already on master and are not fixed in this PR.

Check storage with `GET /api/health`. JSON mode returns HTTP 200. A configured database returns HTTP 200 when `SELECT 1` succeeds and HTTP 503 when Postgres is unreachable.

Cloud cutover helpers:

```bash
npm run harness:validate -- --data-dir ./data
npm run harness:check
npm run harness:backfill -- --data-dir ./data --dry-run
npm run harness:backfill -- --data-dir ./data
npm run harness:verify -- --data-dir ./data
npm run harness:export -- --out ./exported-data
```

## Inventory spreadsheets

On-hand inventory can be exported as a CSV spreadsheet from **Inventory**. Excel and Google Sheets open the file directly. Managers can import the same columns (`SKU`, `UPC`, `Description`, `Batch`, `Qty`, `Location`) to load existing stock:

- **Set on-hand quantities** replaces the quantity for each SKU + batch + location in the file.
- **Add to existing quantities** increases those lines.

Location codes must already exist and be active. Save Excel workbooks as **CSV UTF-8** before importing, and format SKU/UPC/Location as text so leading zeros are kept.

## Install as an app

Saltbox is a Progressive Web App. On a phone or desktop, open the site in Chrome, Edge, or Safari and use **Install app**, **Add to Dock**, or **Add to Home Screen**. The sign-in page also shows install help, and Chromium browsers get an **Install app** button after the install prompt is available.

Installed windows open in standalone mode (no browser chrome) and still use the same sign-in session.

## Validation and tests

Input is checked with Zod plus inventory/auth safeguards:

- User records never return `passwordHash`; create/update payloads reject secret fields
- `passwordHash` and invoice prices stay on the Zod schema. Page data, server actions, and JSON responses are hydrated before they reach the browser, which drops credential keys and strips HTML from text
- Passwords need 8+ characters with a letter and a number; sign-in locks after 5 failures
- HTML/control characters, oversized fields, and unsafe SKU/UPC values are rejected. Location, room, cube, adjustment, and case-item text rejects markup on the way in
- Shipping, shortages, and damage cannot take more than on-hand stock or use inactive locations
- Quantities at or above 500 units (200 for shipments, 20 pallets on a receiving header) require a confirmation checkbox and a matching re-entered amount
- Spreadsheet import is atomic: invalid rows block the whole file, and unknown or inactive locations are rejected

```bash
npm test
```

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
