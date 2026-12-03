import { createHash } from "crypto";
import * as vscode from "vscode";

/**
 * Diagnostic log of every chat request the extension sends, written to the
 * "Lemonade Requests" output channel (Output panel > "Lemonade Requests").
 *
 * It exists to answer "who sent this request, and is it a duplicate of another
 * one?". Each request gets one `start` line and one `end` line. Requests are
 * fingerprinted with short hashes so duplicates and siblings can be matched
 * without keeping the conversation text. The log never contains full messages,
 * only a short preview of the last one (disable with `lemonade.requestLogging`).
 */

export interface RequestLogSink {
	info(message: string): void;
}

export interface RequestSummary {
	messages: number;
	roles: string;
	bytes: number;
	sys: string;
	conv: string;
	prefix: string;
	full: string;
	lastRole: string;
	lastPreview: string;
}

const PREVIEW_CHARS = 100;

function shortHash(text: string): string {
	return createHash("sha1").update(text).digest("hex").slice(0, 8);
}

function contentText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				const p = part as { type?: string; text?: string };
				return typeof p?.text === "string" ? p.text : `[${p?.type ?? "part"}]`;
			})
			.join(" ");
	}
	return "";
}

function previewOf(message: Record<string, unknown> | undefined): string {
	if (!message) {
		return "";
	}
	let text = contentText(message.content);
	const calls = message.tool_calls as Array<{ function?: { name?: string } }> | undefined;
	if (Array.isArray(calls) && calls.length > 0) {
		const names = calls.map((c) => c.function?.name ?? "?").join(",");
		text = `[tool_calls: ${names}] ${text}`;
	}
	text = text.replace(/\s+/g, " ").trim();
	return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}...` : text;
}

/** Fingerprint an OpenAI-style message list. Pure; exported for tests. */
export function summarizeRequest(messages: ReadonlyArray<Record<string, unknown>>, bytes: number): RequestSummary {
	const counts = new Map<string, number>();
	for (const m of messages) {
		const role = String(m.role ?? "?");
		counts.set(role, (counts.get(role) ?? 0) + 1);
	}
	const letter = (role: string) => (role === "system" ? "s" : role === "user" ? "u" : role === "assistant" ? "a" : role === "tool" ? "t" : role);
	const roles = [...counts].map(([role, n]) => `${letter(role)}${n}`).join(" ");
	const last = messages[messages.length - 1];
	return {
		messages: messages.length,
		roles,
		bytes,
		sys: shortHash(JSON.stringify(messages[0] ?? null)),
		conv: shortHash(JSON.stringify(messages.slice(0, 2))),
		prefix: shortHash(JSON.stringify(messages.slice(0, -1))),
		full: shortHash(JSON.stringify(messages)),
		lastRole: String(last?.role ?? "?"),
		lastPreview: previewOf(last),
	};
}

function clock(date: Date): string {
	const pad = (n: number, w = 2) => String(n).padStart(w, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

export interface RequestStartInfo {
	model: string;
	summary: RequestSummary;
	tools: number;
	toolMode?: string;
	maxTokens: number;
	requestedMaxTokens?: number;
	modelOptionKeys: string[];
}

export interface RequestEndInfo {
	outcome: "done" | "cancelled" | "timeout" | "error";
	error?: string;
	usage?: Record<string, unknown>;
	textChars: number;
	toolCalls: number;
}

export interface RequestHandle {
	readonly id: number;
	end(info: RequestEndInfo): void;
}

const NO_HANDLE: RequestHandle = { id: 0, end() {} };

export class RequestLogger {
	private seq = 0;
	private readonly inFlight = new Map<number, number>();
	private readonly seen = new Map<string, number>();
	private lastStart = 0;
	private lastId = 0;

	constructor(
		private readonly getSink: () => RequestLogSink | undefined,
		private readonly isEnabled: () => boolean,
		private readonly now: () => number = Date.now
	) {}

	begin(info: RequestStartInfo): RequestHandle {
		let sink: RequestLogSink | undefined;
		try {
			if (!this.isEnabled()) {
				return NO_HANDLE;
			}
			sink = this.getSink();
			if (!sink) {
				return NO_HANDLE;
			}
		} catch {
			return NO_HANDLE;
		}
		const id = ++this.seq;
		const startedAt = this.now();
		const s = info.summary;
		const running = [...this.inFlight.keys()].map((n) => `#${n}`);
		const relations: string[] = [];
		const dup = this.seen.get(`full:${s.full}`);
		if (dup !== undefined) {
			relations.push(`DUPLICATE-of=#${dup}`);
		}
		const sibling = this.seen.get(`prefix:${s.prefix}`);
		if (sibling !== undefined && sibling !== dup) {
			relations.push(`sibling-of=#${sibling}`);
		}
		const sameConv = this.seen.get(`conv:${s.conv}`);
		if (sameConv !== undefined) {
			relations.push(`same-conv-as=#${sameConv}`);
		}
		this.seen.set(`full:${s.full}`, id);
		this.seen.set(`prefix:${s.prefix}`, id);
		this.seen.set(`conv:${s.conv}`, id);
		if (this.seen.size > 600) {
			for (const key of [...this.seen.keys()].slice(0, 300)) {
				this.seen.delete(key);
			}
		}
		const since = this.lastId ? ` since_#${this.lastId}_start=${((startedAt - this.lastStart) / 1000).toFixed(1)}s` : "";
		const options = [
			`tools=${info.tools}`,
			info.toolMode ? `tool_mode=${info.toolMode}` : "",
			`max_tokens=${info.maxTokens}${info.requestedMaxTokens !== undefined ? `(asked ${info.requestedMaxTokens})` : ""}`,
			info.modelOptionKeys.length ? `model_options=${info.modelOptionKeys.join(",")}` : "",
		].filter(Boolean).join(" ");
		this.safe(sink, `#${id} START ${clock(new Date(startedAt))} model=${info.model} in_flight=${running.length}${running.length ? ` [${running.join(" ")}]` : ""}${since}`
			+ ` | msgs=${s.messages} roles=[${s.roles}] bytes=${s.bytes} sys=${s.sys} conv=${s.conv} prefix=${s.prefix} full=${s.full}`
			+ `${relations.length ? ` ${relations.join(" ")}` : ""} | ${options} | last=${s.lastRole}: "${s.lastPreview}"`);
		this.inFlight.set(id, startedAt);
		this.lastStart = startedAt;
		this.lastId = id;
		let ended = false;
		return {
			id,
			end: (end) => {
				if (ended) {
					return;
				}
				ended = true;
				this.inFlight.delete(id);
				const finishedAt = this.now();
				const usage = end.usage ?? {};
				const tokens = [
					typeof usage["prompt_tokens"] === "number" ? `prompt_tokens=${usage["prompt_tokens"]}` : "",
					typeof usage["completion_tokens"] === "number" ? `completion_tokens=${usage["completion_tokens"]}` : "",
				].filter(Boolean).join(" ");
				this.safe(sink, `#${id} END   ${clock(new Date(finishedAt))} outcome=${end.outcome} duration=${((finishedAt - startedAt) / 1000).toFixed(1)}s`
					+ ` text_chars=${end.textChars} tool_calls=${end.toolCalls}${tokens ? ` ${tokens}` : ""}${end.error ? ` error="${end.error.replace(/\s+/g, " ").slice(0, 200)}"` : ""}`);
			},
		};
	}

	private safe(sink: RequestLogSink, line: string): void {
		try {
			sink.info(line);
		} catch {
			// Logging must never affect a chat request.
		}
	}
}

let channel: vscode.LogOutputChannel | undefined;

/** Shared logger used by the provider. */
export const requestLog = new RequestLogger(
	() => {
		channel ??= vscode.window.createOutputChannel("Lemonade Requests", { log: true });
		return channel;
	},
	() => vscode.workspace.getConfiguration("lemonade").get<boolean>("requestLogging", true)
);
