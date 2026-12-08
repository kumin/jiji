import { NextResponse } from "next/server";

import { errorResponse } from "@/lib/issue-actions";
import { removeLink } from "@/lib/issue-links";
import { currentUser, UNAUTHORIZED_RESPONSE } from "@/lib/require-user";

type RouteContext = { params: Promise<{ id: string; linkId: string }> };

/** Remove a link. It must involve this issue; any other link is "not found". */
export async function DELETE(_request: Request, { params }: RouteContext) {
  const actor = await currentUser();
  if (!actor) return NextResponse.json(UNAUTHORIZED_RESPONSE, { status: 401 });

  const { id, linkId } = await params;
  const result = await removeLink(actor, id, linkId);
  if (!result.ok) return errorResponse(result);
  return new NextResponse(null, { status: 204 });
}
