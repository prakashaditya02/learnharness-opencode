import { openCodeStatusResponse } from "@/src/server";

/** Local service and model catalog only; never reads provider credentials or makes a model request. */
export async function GET(request: Request) {
	return openCodeStatusResponse(request);
}
