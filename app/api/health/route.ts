import { NextResponse } from "next/server";
import { checkDatabaseHealth } from "@/backend/server/db-health";

export const runtime = "nodejs";

export async function GET() {
  const result = await checkDatabaseHealth();
  return NextResponse.json(result.body, { status: result.statusCode });
}
