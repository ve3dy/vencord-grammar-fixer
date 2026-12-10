/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { Link } from "@components/Link";
import { Paragraph } from "@components/Paragraph";
import { SettingsSection } from "@components/settings/tabs/plugins/components/Common";
import { copyWithToast } from "@utils/discord";
import { useAwaiter, useForceUpdater } from "@utils/react";
import { SearchableSelect, showToast, TextInput, useEffect, useMemo, useRef, useState } from "@webpack/common";

import { settings } from ".";
import { Native, testProviderConnection, unwrap } from "./api";
import { cl } from "./styles";
import type { LoginState, ProviderInfo } from "./types";

const LOGIN_POLL_MS = 500;

function useCredentialStatus(providerId: string) {
    const [signal, refresh] = useForceUpdater(true);
    const [status, error] = useAwaiter(async () => unwrap(await Native.getCredentialStatus(providerId)), { fallbackValue: null, deps: [providerId, signal] });
    return [status, refresh, error] as const;
}

function useConnectionTest(providerName: string) {
    const [testing, setTesting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const abortRef = useRef<AbortController | null>(null);

    useEffect(() => () => abortRef.current?.abort(), []);

    async function run() {
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        setTesting(true);
        setError(null);
        try {
            const ms = await testProviderConnection(controller.signal);
            if (!controller.signal.aborted) {
                showToast({ text: `Connected to ${providerName} (${ms} ms).`, variant: "success" });
            }
        } catch (err) {
            if (!controller.signal.aborted) {
                setError(err instanceof Error ? err.message : String(err));
            }
        } finally {
            if (abortRef.current === controller) {
                abortRef.current = null;
                setTesting(false);
            }
        }
    }

    return { testing, error, run };
}

function ApiKeySection({ provider }: { provider: ProviderInfo; }) {
    const [status, refresh, statusError] = useCredentialStatus(provider.id);
    const [key, setKey] = useState("");
    const test = useConnectionTest(provider.name);

    async function save() {
        if (!key.trim()) return;
        await Native.setApiKey(provider.id, key, settings.store.baseUrl);
        setKey("");
        refresh();
        showToast({ text: "API key saved.", variant: "success" });
    }

    async function remove() {
        await Native.signOut(provider.id);
        refresh();
    }

    const storageNote = status && !status.encrypted
        ? "Warning: OS keyring encryption is unavailable, so keys are stored unencrypted (base64) outside Discord."
        : "It's stored encrypted outside Discord and never shown again.";

    return (
        <SettingsSection
            name="API Key"
            id="apiKey"
            description={(status?.signedIn
                ? (status.encrypted
                    ? "A key is saved. Paste a new one to replace it."
                    : "A key is saved, but stored unencrypted (base64) because OS keyring encryption is unavailable. Paste a new one to replace it.")
                : `Paste your API key. ${storageNote} Local servers usually don't need one.`)
                + (provider.needsBaseUrl ? " The key is only sent to the API URL above, save it again if you change the URL." : "")}
            error={statusError ? `Couldn't read saved credentials: ${statusError}` : null}
        >
            <div className={cl("row")}>
                <div className={cl("row-input")}>
                    <TextInput
                        type="password"
                        value={key}
                        onChange={setKey}
                        placeholder={status?.signedIn ? "Saved" : "API key"}
                        onKeyDown={e => {
                            if (e.key === "Enter" && key.trim()) {
                                e.preventDefault();
                                void save();
                            }
                        }}
                    />
                </div>
                <Button disabled={!key.trim()} onClick={save}>Save</Button>
                {status?.signedIn && <Button variant="secondary" disabled={test.testing} onClick={test.run}>{test.testing ? "Testing..." : "Test"}</Button>}
                {status?.signedIn && <Button variant="dangerSecondary" onClick={remove}>Remove</Button>}
            </div>
            {test.error && <Paragraph size="sm" className={cl("status-error")}>{test.error}</Paragraph>}
        </SettingsSection>
    );
}

function LoginProgress({ state, onSubmit }: { state: LoginState; onSubmit(value: string): void; }) {
    const [input, setInput] = useState("");

    switch (state.status) {
        case "starting":
            return <Paragraph>Signing in...</Paragraph>;
        case "browser":
            return <Paragraph>Finish signing in in your browser. Didn't open? <Link href={state.url}>Open the sign in page</Link></Paragraph>;
        case "device":
            return (
                <div className={cl("row")}>
                    <Paragraph>Enter <b>{state.code}</b> at <Link href={state.url}>{state.url}</Link></Paragraph>
                    <Button size="small" variant="secondary" onClick={() => copyWithToast(state.code, "Code copied.")}>Copy code</Button>
                </div>
            );
        case "input":
            return (
                <>
                    <Paragraph>{state.prompt}{state.url && <> (<Link href={state.url}>open page</Link>)</>}</Paragraph>
                    <div className={cl("row")} style={{ marginTop: 8 }}>
                        <div className={cl("row-input")}>
                            <TextInput
                                value={input}
                                onChange={setInput}
                                onKeyDown={e => {
                                    if (e.key === "Enter" && input.trim()) {
                                        e.preventDefault();
                                        onSubmit(input.trim());
                                    }
                                }}
                            />
                        </div>
                        <Button disabled={!input.trim()} onClick={() => onSubmit(input.trim())}>Submit</Button>
                    </div>
                </>
            );
        case "error":
            return <Paragraph className={cl("status-error")}>{state.error}</Paragraph>;
        case "done":
            return null;
    }
}

function SignInSection({ provider }: { provider: ProviderInfo; }) {
    const [status, refresh, statusError] = useCredentialStatus(provider.id);
    const [sessionId, setSessionId] = useState<string | null>(null);
    const [login, setLogin] = useState<LoginState | null>(null);
    const displayName = provider.name.replace(" (sign in)", "");
    const test = useConnectionTest(displayName);

    useEffect(() => {
        if (!sessionId) return;

        const interval = setInterval(async () => {
            const state = await Native.getLoginState(sessionId);
            setLogin(state);
            if (state.status === "done" || state.status === "error") {
                setSessionId(null);
                refresh();
            }
        }, LOGIN_POLL_MS);

        return () => {
            clearInterval(interval);
            Native.cancelLogin(sessionId);
        };
    }, [sessionId]);

    async function signIn() {
        setLogin({ status: "starting" });
        try {
            setSessionId(unwrap(await Native.startLogin(provider.id)));
        } catch (error) {
            setLogin({ status: "error", error: String(error) });
        }
    }

    async function signOut() {
        await Native.signOut(provider.id);
        setLogin(null);
        refresh();
    }

    const accountStorageNote = status && !status.encrypted
        ? "Warning: OS keyring encryption is unavailable, so the login is stored unencrypted (base64) outside Discord."
        : "The login is stored encrypted outside Discord.";

    return (
        <SettingsSection
            name="Account"
            id="account"
            description={`Sign in with your ${displayName} account. ${accountStorageNote}`}
            error={statusError ? `Couldn't read saved credentials: ${statusError}` : null}
        >
            {status?.signedIn && !sessionId
                ? (
                    <>
                        <div className={cl("row")}>
                            <span className={cl("status-dot")} aria-hidden="true" />
                            <Paragraph>Signed in{status.label && <> as <b>{status.label}</b></>}</Paragraph>
                            <Button size="small" variant="secondary" disabled={test.testing} onClick={test.run}>{test.testing ? "Testing..." : "Test"}</Button>
                            <Button size="small" variant="dangerSecondary" onClick={signOut}>Sign out</Button>
                        </div>
                        {test.error && <Paragraph size="sm" className={cl("status-error")}>{test.error}</Paragraph>}
                    </>
                )
                : (
                    <>
                        {login && <LoginProgress state={login} onSubmit={value => sessionId && Native.submitLoginInput(sessionId, value)} />}
                        {!sessionId && <Button style={{ marginTop: 8 }} onClick={signIn}>{login?.status === "error" ? "Try again" : "Sign in"}</Button>}
                        {sessionId && <Button style={{ marginTop: 8 }} variant="secondary" onClick={() => { setSessionId(null); setLogin(null); }}>Cancel</Button>}
                    </>
                )}
        </SettingsSection>
    );
}

const OTHER_MODEL = "\0other";

function ModelSection({ provider }: { provider: ProviderInfo; }) {
    const { model } = settings.use(["model"]);
    const listed = provider.models.some(m => m.id === model);
    // the text box is only for models missing from the list, or providers without one
    const [typing, setTyping] = useState(() => !listed && !!model);
    const showInput = !provider.models.length || typing;
    const modelOptions = useMemo(() => [
        ...provider.models.map(({ id, name }) => ({ label: name === id ? id : `${name} (${id})`, value: id })),
        { label: "Other model id...", value: OTHER_MODEL }
    ], [provider.models]);

    return (
        <SettingsSection name="Model" id="model" description="Small, fast models work best.">
            {provider.models.length > 0 && (
                <SearchableSelect
                    options={modelOptions}
                    value={typing ? OTHER_MODEL : listed ? model : undefined}
                    placeholder={`Search ${provider.models.length} models`}
                    maxVisibleItems={8}
                    closeOnSelect
                    onChange={(id: string) => {
                        setTyping(id === OTHER_MODEL);
                        if (id !== OTHER_MODEL) settings.store.model = id;
                    }}
                />
            )}
            {showInput && (
                <div style={{ marginTop: provider.models.length ? 8 : 0 }}>
                    <TextInput value={model} onChange={(id: string) => settings.store.model = id} placeholder="Model id, like gpt-5-mini" />
                </div>
            )}
        </SettingsSection>
    );
}

export function ProviderSettings() {
    const { provider: providerId, baseUrl } = settings.use(["provider", "baseUrl"]);
    const [providers, error] = useAwaiter(async () => unwrap(await Native.getProviders()), { fallbackValue: null });
    const provider = providers?.find(p => p.id === providerId);
    const providerOptions = useMemo(() => providers?.map(({ id, name }) => ({ label: name, value: id })) ?? [], [providers]);

    function selectProvider(id: string) {
        settings.store.provider = id;
        settings.store.model = providers?.find(p => p.id === id)?.defaultModel ?? "";
    }

    return (
        <>
            <SettingsSection
                name="Provider"
                id="provider"
                description="LanguageTool is free. AI providers catch far more grammar mistakes and can suggest replies. Sign in with a subscription or use an API key."
                error={error ? `Couldn't load the provider list: ${error}` : null}
            >
                <SearchableSelect
                    options={providerOptions}
                    value={providerId}
                    placeholder={providers ? `Search ${providers.length} providers` : "Loading providers..."}
                    maxVisibleItems={8}
                    closeOnSelect
                    onChange={selectProvider}
                />
            </SettingsSection>

            {provider?.needsBaseUrl && (
                <SettingsSection key={`baseUrl:${provider.id}`} name="API URL" id="baseUrl" description={`Your provider's API URL, like ${provider.baseUrlHint}`}>
                    <TextInput value={baseUrl} onChange={(url: string) => settings.store.baseUrl = url} placeholder={provider.baseUrlHint} />
                </SettingsSection>
            )}
            {provider?.auth === "apiKey" && <ApiKeySection key={`apiKey:${provider.id}`} provider={provider} />}
            {provider?.auth === "oauth" && <SignInSection key={`oauth:${provider.id}`} provider={provider} />}
            {provider && provider.auth !== "none" && <ModelSection key={`model:${provider.id}`} provider={provider} />}
        </>
    );
}
