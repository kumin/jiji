import { NextResponse } from "next/server";

import { errorResponse } from "@/lib/issue-actions";
import { addLink } from "@/lib/issue-links";
import { currentUser, UNAUTHORIZED_RESPONSE } from "@/lib/require-user";

type RouteContext = { params: Promise<{ id: string }> };

/** Link this issue to another: `{ type: "BLOCKS" | "BLOCKED_BY" | "RELATES_TO", issue }`. */
export async function POST(request: Request, { params }: RouteContext) {
  const actor = await currentUser();
  if (!actor) return NextResponse.json(UNAUTHORIZED_RESPONSE, { status: 401 });

  const { id } = await params;
  const result = await addLink(actor, id, await request.json().catch(() => null));
  if (!result.ok) return errorResponse(result);
  return NextResponse.json({ link: result.value }, { status: 201 });
}
