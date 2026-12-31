"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { OpenCodeStatus, UserSettings } from "@/src/core";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { checkOpenCodeStatus } from "@/components/model-catalog";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

export function openCodeStatusLabel(status: OpenCodeStatus | null): string {
	switch (status?.state) {
		case "not-found": return "Background service not found";
		case "connected": return `Version ${status.version ?? "unknown"} · ${status.modelCount ?? 0} ${status.modelCount === 1 ? "model" : "models"} with tool support`;
		default: return "Not checked";
	}
}

const LEARN_HEADERS = { "x-learnharness-opencode": "1" };

export function OpenCodeServiceStatus() {
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<OpenCodeStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const [learnCommand, setLearnCommand] = useState<{ state: "missing" | "installed" | "differs"; file: string } | null>(null);
	const [learnBusy, setLearnBusy] = useState(false);
	const [learnError, setLearnError] = useState<string | null>(null);
	const [confirmReplace, setConfirmReplace] = useState(false);
	const [cleaning, setCleaning] = useState(false);
	const [cleanup, setCleanup] = useState<string | null>(null);
	const request = useRef<AbortController | null>(null);
	const settingsRead = useRef<AbortController | null>(null);
	const settingsWrite = useRef<AbortController | null>(null);

	const read = useCallback(async () => {
		settingsRead.current?.abort();
		const controller = new AbortController();
		settingsRead.current = controller;
		setLoaded(false);
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error("settings unavailable");
			const body = await response.json() as { settings: UserSettings | null };
			if (!controller.signal.aborted) {
				setEnabled(body.settings?.opencode?.enabled === true);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not load OpenCode settings.");
		}
	}, []);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); };
	}, [read]);
	useSettingsSaved((section) => { if (section === "opencode") void read(); });

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/opencode", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next }),
				signal: controller.signal,
			});
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.opencode?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.opencode.enabled);
				notifySettingsSaved("opencode");
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not save OpenCode settings.");
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	const refresh = useCallback(async (explicit = false) => {
		if (!enabled) return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setBusy(true);
		try {
			const value = await checkOpenCodeStatus(explicit);
			if (!controller.signal.aborted) setStatus(value);
		} catch {
			if (!controller.signal.aborted) setStatus(null);
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, [enabled]);
	useEffect(() => {
		if (enabled) void refresh();
		else { request.current?.abort(); setStatus(null); setBusy(false); }
		return () => request.current?.abort();
	}, [enabled, refresh]);

	useEffect(() => {
		if (!enabled) { setLearnCommand(null); return; }
		const controller = new AbortController();
		fetch("/api/opencode/learn-command", { cache: "no-store", headers: LEARN_HEADERS, signal: controller.signal })
			.then(async (response) => { if (response.ok) setLearnCommand(await response.json()); })
			.catch(() => {});
		return () => controller.abort();
	}, [enabled]);
	const installLearn = async (replace: boolean) => {
		setLearnBusy(true);
		setLearnError(null);
		try {
			const response = await fetch("/api/opencode/learn-command", {
				method: "POST", cache: "no-store", headers: { ...LEARN_HEADERS, "Content-Type": "application/json" }, body: JSON.stringify({ replace }),
			});
			const body = await response.json() as { state?: "missing" | "installed" | "differs"; file?: string; error?: string };
			if (body.state && body.file) setLearnCommand({ state: body.state, file: body.file });
			if (!response.ok) setLearnError(body.error ?? "Could not install the /learn command.");
		} catch {
			setLearnError("Could not install the /learn command.");
		} finally {
			setLearnBusy(false);
			setConfirmReplace(false);
		}
	};
	const learnLabel = learnCommand?.state === "installed" ? "Installed" : learnCommand?.state === "differs" ? "Differs from this version" : learnCommand ? "Not installed" : "Checking…";

	const removeLeftovers = async () => {
		setCleaning(true);
		setCleanup(null);
		try {
			const response = await fetch("/api/opencode/sessions", { method: "DELETE", cache: "no-store", headers: { "x-learnharness-opencode": "1" } });
			const body = await response.json() as { removed?: number };
			if (!response.ok || !Number.isSafeInteger(body.removed)) throw new Error("cleanup failed");
			setCleanup(body.removed === 0 ? "No leftover tutor sessions." : `Removed ${body.removed} leftover tutor ${body.removed === 1 ? "session" : "sessions"}.`);
		} catch {
			setCleanup("Could not clean up tutor sessions.");
		} finally {
			setCleaning(false);
		}
	};

	return <div className="space-y-2" data-testid="opencode-service">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">OpenCode</span>
			<Toggle label="OpenCode" checked={enabled} disabled={!loaded || saving} onChange={(next) => void save(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy ? "Checking…" : openCodeStatusLabel(status)}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={busy} onClick={() => void refresh(true)} data-testid="opencode-check-again">Check again</Button>
			</div>
			{!busy && status?.catalogError && <p role="alert" className="text-xs text-error">{status.catalogError}</p>}
			<p className="text-xs leading-relaxed text-muted-foreground"><strong className="font-medium">Sign in with OpenCode in your terminal, then select a model in Models.</strong> LearnHarness uses your running OpenCode background service and its models; it never reads or stores your provider credentials.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Tutor sessions run under a hidden <code>learnharness</code> agent (installed in your OpenCode config on first check) with OpenCode&apos;s own tools denied. OpenCode controls routing and billing, including free-tier limits.</p>
			<div className="flex flex-wrap items-center gap-3" data-testid="opencode-learn-command">
				<span className="text-xs text-foreground"><code>/learn</code> command</span>
				<span role="status" className="text-xs text-muted-foreground">{learnLabel}</span>
				{learnCommand && learnCommand.state !== "installed" && !confirmReplace && (
					<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={learnBusy}
						onClick={() => learnCommand.state === "differs" ? setConfirmReplace(true) : void installLearn(false)} data-testid="opencode-learn-install">
						{learnCommand.state === "differs" ? "Replace" : "Install /learn command"}
					</Button>
				)}
				{confirmReplace && <>
					<span className="text-xs text-muted-foreground">Replace {learnCommand?.file}?</span>
					<Button type="button" size="xs" variant="outline" className="cursor-pointer" disabled={learnBusy} onClick={() => void installLearn(true)} data-testid="opencode-learn-replace">Replace</Button>
					<Button type="button" size="xs" variant="ghost" className="cursor-pointer" disabled={learnBusy} onClick={() => setConfirmReplace(false)}>Cancel</Button>
				</>}
			</div>
			{learnError && <p role="alert" className="text-xs text-error">{learnError}</p>}
			<p className="text-xs leading-relaxed text-muted-foreground">In an OpenCode session, <code>/learn &lt;concept&gt;</code> hands your current work to a new LearnHarness session in this folder. LearnHarness never writes to the engineering session.</p>
			<div className="flex flex-wrap items-center gap-3">
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={cleaning} onClick={() => void removeLeftovers()} data-testid="opencode-cleanup">Clean up tutor sessions</Button>
				<span role="status" className="text-xs text-muted-foreground">{cleaning ? "Cleaning up…" : cleanup}</span>
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground">Removes tutor sessions LearnHarness left in your OpenCode session list when it stopped mid-question. Your own OpenCode sessions are never touched.</p>
		</>}
	</div>;
}
