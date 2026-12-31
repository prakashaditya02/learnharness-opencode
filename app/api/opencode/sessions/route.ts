import { openCodeSessionsCleanupResponse } from "@/src/server";

/** Removes tutor sessions earlier LearnHarness runs left in OpenCode; never touches other sessions. */
export async function DELETE(request: Request) {
	return openCodeSessionsCleanupResponse(request);
}
