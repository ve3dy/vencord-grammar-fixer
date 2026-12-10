/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, useEffect, useState } from "@webpack/common";

import { settings } from ".";
import { cancelActiveCheck, checkText } from "./api";
import { applyFixes, type Fix } from "./diff";
import { setDraft } from "./draft";
import { type Style, styles } from "./prompts";
import { cl } from "./styles";
import type { GrammarMatch } from "./types";

const CONTEXT_LENGTH = 40;
const STYLE_ENTRIES = Object.entries(styles) as [Style, { label: string; prompt: string; }][];

/** About CONTEXT_LENGTH characters around the issue, without cutting words in half */
function contextBounds(text: string, offset: number, length: number) {
    let start = Math.max(0, offset - CONTEXT_LENGTH);
    if (start > 0 && /\S/.test(text[start - 1])) {
        const space = text.slice(start, offset).search(/\s/);
        start = space === -1 ? offset : start + space + 1;
    }

    const issueEnd = offset + length;
    let end = Math.min(text.length, issueEnd + CONTEXT_LENGTH);
    if (end < text.length && /\S/.test(text[end])) {
        const space = text.slice(issueEnd, end).search(/\s\S*$/);
        end = space === -1 ? issueEnd : issueEnd + space;
    }

    return [start, end];
}

function Issue({ text, match, choice, onChoose }: { text: string; match: GrammarMatch; choice: string | null; onChoose(value: string | null): void; }) {
    const { message, offset, length } = match;
    const [start, end] = contextBounds(text, offset, length);
    const original = text.slice(offset, offset + length);
    const ignored = choice === null;

    return (
        <div className={cl("issue")}>
            {message && <Paragraph size="sm" className={cl("message")}>{message}</Paragraph>}
            <Paragraph>
                {start > 0 && "..."}
                {text.slice(start, offset)}
                <span className={cl(ignored ? "ignored" : "error")}>{original}</span>
                {!ignored && choice !== original && choice !== "" && (
                    <span className={cl("addition")}>{choice}</span>
                )}
                {text.slice(offset + length, end)}
                {end < text.length && "..."}
            </Paragraph>
            <div className={cl("choices")}>
                {match.replacements.slice(0, 4).map(({ value }) => (
                    <Button key={value} size="min" variant={choice === value ? "primary" : "secondary"} onClick={() => onChoose(value)}>
                        {value || "(remove)"}
                    </Button>
                ))}
                <Button size="min" variant={ignored ? "primary" : "secondary"} onClick={() => onChoose(null)}>
                    Ignore
                </Button>
            </div>
        </div>
    );
}

function LoadingSkeleton() {
    return (
        <>
            {[0, 1].map(key => (
                <div key={key} className={cl("skeleton")} aria-hidden="true">
                    <div className={cl("skeleton-line")} />
                    <div className={`${cl("skeleton-line")} ${cl("skeleton-line-short")}`} />
                    <div className={cl("skeleton-pills")}>
                        <div className={cl("skeleton-pill")} />
                        <div className={cl("skeleton-pill")} />
                    </div>
                </div>
            ))}
        </>
    );
}

function FixModal({ channelId, text, ...props }: RenderModalProps & { channelId: string; text: string; }) {
    const isAi = settings.store.provider !== "languagetool";
    const [style, setStyle] = useState<Style>(() => settings.store.style);
    const [attempt, setAttempt] = useState(0);
    const [matches, setMatches] = useState<GrammarMatch[]>([]);
    const [pending, setPending] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [choices, setChoices] = useState<Record<number, string | null>>({});

    useEffect(() => {
        let active = true;
        setPending(true);
        setError(null);
        setChoices({});

        const request = checkText(text, { style, force: attempt > 0 });
        request.then(
            result => {
                if (!active) return;
                setMatches(result);
                setPending(false);
            },
            err => {
                if (!active) return;
                setMatches([]);
                setError(err instanceof Error ? err.message : String(err));
                setPending(false);
            }
        );

        return () => {
            active = false;
            cancelActiveCheck(request);
        };
    }, [text, style, attempt]);

    const chosen = matches.map((match, i) => i in choices ? choices[i] : match.replacements[0]?.value ?? null);
    const selectedCount = chosen.filter(value => value !== null).length;
    const fixedText = applyFixes(text, matches.flatMap<Fix>(({ offset, length }, i) => chosen[i] === null ? [] : [{ offset, length, value: chosen[i] }]));
    const canApply = !pending && !error && fixedText !== text;

    function applyAndClose() {
        if (!canApply) return;
        setDraft(channelId, fixedText);
        props.onClose();
    }

    function toggleAll() {
        const ignoreAll = selectedCount > 0;
        const next: Record<number, string | null> = {};
        matches.forEach((match, i) => {
            next[i] = ignoreAll ? null : (match.replacements[0]?.value ?? null);
        });
        setChoices(next);
    }

    useEffect(() => {
        if (!canApply) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                setDraft(channelId, fixedText);
                props.onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [canApply, channelId, fixedText, props.onClose]);
    const showToolbar = isAi || matches.length > 1;
    const subtitle = pending
        ? "Checking..."
        : error
            ? null
            : matches.length
                ? null
                : "No issues found.";

    return (
        <Modal
            {...props}
            title="Fix Grammar"
            subtitle={subtitle}
            actions={[
                { text: "Cancel", variant: "secondary", onClick: props.onClose },
                ...(error ? [{ text: "Retry", variant: "primary" as const, onClick: () => setAttempt(n => n + 1) }] : []),
                ...(!error ? [{
                    text: selectedCount > 0 ? `Apply (${selectedCount})` : "Apply",
                    variant: "primary" as const,
                    disabled: !canApply,
                    onClick: applyAndClose
                }] : [])
            ]}
        >
            {showToolbar && (
                <div className={cl("toolbar")}>
                    {isAi && (
                        <div className={cl("styles")} role="group" aria-label="Writing style">
                            {STYLE_ENTRIES.map(([key, { label }]) => (
                                <Button
                                    key={key}
                                    size="min"
                                    variant={style === key ? "primary" : "secondary"}
                                    disabled={pending && style === key}
                                    onClick={() => setStyle(key)}
                                >
                                    {label === "Minimal changes" ? "Minimal" : label}
                                </Button>
                            ))}
                        </div>
                    )}
                    {!pending && !error && matches.length > 1 && (
                        <div className={cl("bulk")}>
                            <Paragraph size="xs" className={cl("count")}>{selectedCount}/{matches.length}</Paragraph>
                            <Button size="min" variant="secondary" onClick={toggleAll}>
                                {selectedCount > 0 ? "Ignore all" : "Accept all"}
                            </Button>
                        </div>
                    )}
                </div>
            )}

            {pending && <LoadingSkeleton />}
            {!pending && error && <Paragraph className={cl("error-banner")}>{error}</Paragraph>}
            {!pending && !error && matches.map((match, i) => (
                <Issue
                    key={`${match.offset}-${match.length}`}
                    text={text}
                    match={match}
                    choice={chosen[i]}
                    onChoose={value => setChoices(prev => ({ ...prev, [i]: value }))}
                />
            ))}
        </Modal>
    );
}

export function openFixModal(channelId: string, text: string) {
    openModal(props => <FixModal {...props} channelId={channelId} text={text} />);
}
