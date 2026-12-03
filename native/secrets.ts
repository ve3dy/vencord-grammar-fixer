/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { NativeSettings } from "@main/settings";
import { safeStorage } from "electron";

import type { OAuthCredentials } from "./oauth/types";

// Credentials live in the main process only. They never reach Discord's renderer,
// settings.json or Vencord's cloud sync, and are encrypted with the OS keyring when one is available.

export type Credential =
    /** `baseUrl` is set for providers whose URL the user enters, the key is only ever sent there */
    | { type: "apiKey"; key: string; baseUrl?: string; }
    | { type: "oauth"; creds: OAuthCredentials; };

function store(): Record<string, string> {
    // read back through the store after creating the objects: `??=` returns the plain object,
    // and writes to it bypass the proxy, so they would never be saved to disk
    const { plugins } = NativeSettings.store;
    plugins.GrammarFixer ??= {};
    plugins.GrammarFixer.credentials ??= {};
    return plugins.GrammarFixer.credentials;
}

export interface StoredCredential {
    credential: Credential;
    encrypted: boolean;
}

export function isEncryptionAvailable(): boolean {
    try {
        return safeStorage.isEncryptionAvailable();
    } catch {
        return false;
    }
}

export function readCredential(providerId: string): StoredCredential | undefined {
    const stored = store()[providerId];
    if (!stored) return undefined;

    const sep = stored.indexOf(":");
    if (sep <= 0) throw new Error("Saved credentials are corrupted. Remove or re-save them in settings.");

    const scheme = stored.slice(0, sep);
    const data = stored.slice(sep + 1);
    const bytes = Buffer.from(data, "base64");

    let json: string;
    if (scheme === "enc") {
        try {
            json = safeStorage.decryptString(bytes);
        } catch {
            throw new Error("Could not decrypt saved credentials. Unlock your system keyring and try again.");
        }
    } else if (scheme === "raw") {
        json = bytes.toString("utf8");
    } else {
        throw new Error("Saved credentials use an unknown format. Remove or re-save them in settings.");
    }

    try {
        return { credential: JSON.parse(json) as Credential, encrypted: scheme === "enc" };
    } catch {
        throw new Error("Saved credentials could not be parsed. Remove or re-save them in settings.");
    }
}

export function getCredential(providerId: string): Credential | undefined {
    return readCredential(providerId)?.credential;
}

export function setCredential(providerId: string, credential: Credential) {
    const json = JSON.stringify(credential);
    store()[providerId] = isEncryptionAvailable()
        ? `enc:${safeStorage.encryptString(json).toString("base64")}`
        : `raw:${Buffer.from(json).toString("base64")}`;
}

export function deleteCredential(providerId: string) {
    delete store()[providerId];
}
