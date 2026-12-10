/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { PluginNative } from "@utils/types";

import { settings } from ".";
import { diff } from "./diff";
import { protectMarkup } from "./markup";
import type * as NativeApi from "./native";
import { fixInput, fixPrompt, replyInput, replyPrompt, type Style } from "./prompts";
import type { GrammarMatch, NativeResult } from "./types";

export const Native = VencordNative.pluginHelpers.GrammarFixer as PluginNative<typeof NativeApi>;

export function unwrap<T>(result: NativeResult<T>) {
    if (!result.ok) throw new Error(result.error);
    return result.value;
}

async function complete(system: string, text: string, signal?: AbortSignal) {
    const { provider, model, baseUrl } = settings.store;
    if (!model) throw new Error("Pick a model in the GrammarFixer settings first.");
    if (signal?.aborted) throw new Error("Request cancelled");

    const requestId = crypto.randomUUID();
    const onAbort = () => { void Native.cancelComplete(requestId); };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
        const reply = unwrap(await Native.complete({ requestId, providerId: provider, model, baseUrl, system, text }));
        return reply.trim();
    } finally {
        signal?.removeEventListener("abort", onAbort);
    }
}

async function runCheck(text: string, style: Style, signal?: AbortSignal) {
    const { provider, picky } = settings.store;
    if (provider === "languagetool") return unwrap(await Native.checkGrammar(text, picky));

    const draft = protectMarkup(text);
    // only links, mentions, emojis or code, nothing to fix
    if (!/\p{L}/u.test(draft.text)) return [];

    const reply = await complete(fixPrompt(style), fixInput(draft.text), signal);
    const fixed = draft.restore(reply.replace(/^<draft>\s*|\s*<\/draft>$/g, ""));
    // a reply much shorter than the message is an answer or a cut off reply, not a fix. Applying it would wipe the draft
    if (text.length > 20 && fixed.length < text.length * 0.4)
        throw new Error("The AI's reply doesn't look like a fixed message, try again or pick another model.");

    return diff(text, fixed);
}

let lastCheck: { key: string; result: Promise<GrammarMatch[]>; abort: AbortController; } | undefined;

export interface CheckOptions {
    style?: Style;
    force?: boolean;
}

/** Reuses the last check of the same text, so a check started when the pointer reaches the Fix button is ready sooner */
export function checkText(text: string, { style, force = false }: CheckOptions = {}) {
    const { provider, model, baseUrl, picky } = settings.store;
    const effectiveStyle = style ?? settings.store.style;
    const key = JSON.stringify([text, provider, model, baseUrl, effectiveStyle, picky]);

    if (force || lastCheck?.key !== key) {
        lastCheck?.abort.abort();
        const abort = new AbortController();
        const result = runCheck(text, effectiveStyle, abort.signal);
        lastCheck = { key, result, abort };
        // don't keep failures, opening the modal again should retry
        result.catch(() => {
            if (lastCheck?.result === result) lastCheck = undefined;
        });
    }

    return lastCheck.result;
}

/** Cancels the currently active check when the modal is dismissed early */
export function cancelActiveCheck(result: Promise<GrammarMatch[]> | undefined) {
    if (!result || lastCheck?.result !== result) return;
    lastCheck.abort.abort();
    lastCheck = undefined;
}

export async function suggestReply(message: string, notes: string, style?: Style, signal?: AbortSignal) {
    const draft = protectMarkup(notes.trim());
    const effectiveStyle = style ?? settings.store.style;
    return draft.restore(await complete(replyPrompt(effectiveStyle), replyInput(message, draft.text), signal));
}

/** Runs a tiny round-trip check against the currently selected provider and returns latency in ms */
export async function testProviderConnection(signal?: AbortSignal) {
    const start = performance.now();
    if (settings.store.provider === "languagetool") {
        unwrap(await Native.checkGrammar("hello world", false));
    } else {
        await complete("Reply with OK only.", "ping", signal);
    }
    return Math.max(1, Math.round(performance.now() - start));
}
