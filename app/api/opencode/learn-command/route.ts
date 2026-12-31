import { openCodeLearnCommandResponse } from "@/src/server";

/** The global OpenCode `/learn` command file: its state, and installing it on request. */
export async function GET(request: Request) {
	return openCodeLearnCommandResponse(request);
}

export async function POST(request: Request) {
	return openCodeLearnCommandResponse(request);
}
