import { getTransactionRows } from "@/backend/server/inventory-service";
import { requireApiPermission } from "@/backend/server/dal";
import { jsonError, jsonOk } from "@/backend/server/http";

export async function GET(request: Request) {
  try {
    await requireApiPermission("viewTransactions");
    const url = new URL(request.url);
    const limitRaw = url.searchParams.get("limit");
    const offsetRaw = url.searchParams.get("offset");
    const limit = limitRaw == null ? undefined : Number(limitRaw);
    const offset = offsetRaw == null ? undefined : Number(offsetRaw);
    return jsonOk(await getTransactionRows({ limit, offset }));
  } catch (error) {
    return jsonError(error);
  }
}
