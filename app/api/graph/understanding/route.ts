import { graphUnderstanding } from "@/src/server";

/**
 * GET /api/graph/understanding — per proposition, the learner's latest
 * verdict with its cited evidence, and the repository locations it was
 * taught against (src/server/learner-evidence.ts).
 */

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json(graphUnderstanding());
}
