import type { ImageContent, Message, TextContent, Tool } from "@earendil-works/pi-ai";
import type { OpenCodeImage } from "./runtime.ts";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

export type OpenCodeInput = {
	systemPrompt: string;
	tools: Tool[];
	/** The whole active history as one prompt for a fresh OpenCode session. */
	prompt: string;
	/** The latest user message's images, attached to the prompt. */
	images: OpenCodeImage[];
};

const IMAGE_PLACEHOLDER = "[image omitted from replayed history]";
const ATTACHED_PLACEHOLDER = "[image attached to this prompt]";

function contentText(content: string | (TextContent | ImageContent)[], placeholder = IMAGE_PLACEHOLDER): string {
	if (typeof content === "string") return content;
	return content.map((block) => block.type === "text" ? block.text : placeholder).join("\n");
}

function imagesOf(message: Message | undefined): OpenCodeImage[] {
	if (message?.role !== "user" || typeof message.content === "string") return [];
	return message.content.flatMap((block) => block.type === "image" ? [{ data: block.data, mimeType: block.mimeType }] : []);
}

function replayLines(message: Message, attached: Message | undefined): string[] {
	switch (message.role) {
		case "system":
			return [];
		case "user":
			return [`[user]\n${contentText(message.content, message === attached ? ATTACHED_PLACEHOLDER : IMAGE_PLACEHOLDER)}`];
		case "assistant":
			return message.content.flatMap((block) => {
				if (block.type === "text") return block.text ? [`[assistant]\n${block.text}`] : [];
				if (block.type === "toolCall") return [`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`];
				return [];
			});
		case "toolResult":
			return [`[tool result ${message.toolName}${message.isError ? " error" : ""}]\n${contentText(message.content)}`];
	}
}

/** A single leading user message is sent as-is. Longer histories are a
 * labelled transcript; tool labels use LearnHarness's bare tool names because
 * each OpenCode run exposes them under its own MCP namespace. With `vision`,
 * the latest user message's images are attached; older ones stay placeholders. */
export function toOpenCodeInput(messages: Message[], vision = false): OpenCodeInput {
	const conversation = messages.filter((message) => message.role !== "system");
	const tools = getCurrentTools(messages);
	const systemPrompt = getCurrentSystemPrompt(messages);
	const latestUser = conversation.findLast((message) => message.role === "user");
	const attached = vision && imagesOf(latestUser).length ? latestUser : undefined;
	const images = imagesOf(attached);
	const [first] = conversation;
	if (conversation.length === 1 && first?.role === "user") {
		return { systemPrompt, tools, images, prompt: contentText(first.content, attached ? ATTACHED_PLACEHOLDER : IMAGE_PLACEHOLDER) };
	}
	const lines = conversation.flatMap((message) => replayLines(message, attached));
	const prompt = [
		"The conversation so far is replayed below as a labelled transcript. Tool calls in it used the tools you have now (same names without the namespace prefix). Continue as the assistant from the end of the transcript; do not repeat earlier replies.",
		...lines,
	].join("\n\n");
	return { systemPrompt, tools, images, prompt };
}
