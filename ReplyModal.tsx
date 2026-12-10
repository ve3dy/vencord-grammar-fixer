/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import { copyWithToast } from "@utils/discord";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, TextArea, useEffect, useRef, useState } from "@webpack/common";

import { settings } from ".";
import { suggestReply } from "./api";
import { getDraft, setDraft } from "./draft";
import { type Style, styles } from "./prompts";
import { cl } from "./styles";

const STYLE_ENTRIES = Object.entries(styles) as [Style, { label: string; prompt: string; }][];

function ReplyModal({ channelId, message, ...props }: RenderModalProps & { channelId: string; message: string; }) {
    // a started draft is usually what the user wants to say
    const [notes, setNotes] = useState(() => getDraft(channelId));
    const [style, setStyle] = useState<Style>(() => settings.store.style);
    const [reply, setReply] = useState("");
    const [pending, setPending] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const abortRef = useRef<AbortController | null>(null);

    useEffect(() => () => abortRef.current?.abort(), []);

    async function write(targetStyle = style) {
        if (!notes.trim()) return;
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        setPending(true);
        setError(null);
        try {
            const result = await suggestReply(message, notes, targetStyle, controller.signal);
            if (!controller.signal.aborted) setReply(result);
        } catch (e) {
            if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
        } finally {
            if (abortRef.current === controller) {
                abortRef.current = null;
                setPending(false);
            }
        }
    }

    function useReply() {
        if (pending || !reply.trim()) return;
        setDraft(channelId, reply);
        props.onClose();
    }

    const canWrite = !pending && !!notes.trim();

    return (
        <Modal
            {...props}
            title="Suggest Reply"
            subtitle={pending ? "Writing a reply..." : null}
            actions={[
                { text: "Cancel", variant: "secondary", onClick: props.onClose },
                reply
                    ? { text: "Rewrite", variant: "secondary", disabled: !canWrite, onClick: () => write() }
                    : { text: "Write Reply", variant: "primary", disabled: !canWrite, onClick: () => write() },
                ...(reply ? [{
                    text: "Use Reply",
                    variant: "primary" as const,
                    disabled: pending || !reply.trim(),
                    onClick: useReply
                }] : [])
            ]}
        >
            <Paragraph className={cl("context")}>{message}</Paragraph>

            <div className={cl("styles")} role="group" aria-label="Writing style">
                {STYLE_ENTRIES.map(([key, { label }]) => (
                    <Button
                        key={key}
                        size="min"
                        variant={style === key ? "primary" : "secondary"}
                        disabled={pending}
                        onClick={() => setStyle(key)}
                    >
                        {label === "Minimal changes" ? "Minimal" : label}
                    </Button>
                ))}
            </div>

            <Paragraph size="sm" weight="medium" className={cl("label")}>What do you want to say?</Paragraph>
            <TextArea
                value={notes}
                onChange={setNotes}
                rows={2}
                placeholder="Rough notes in any language, like: yes but I'll be 10 min late (Ctrl+Enter to write)"
                onKeyDown={e => {
                    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && canWrite) {
                        e.preventDefault();
                        void write();
                    }
                }}
                autoFocus
            />

            {error && <Paragraph className={cl("error-banner")}>{error}</Paragraph>}

            {reply && (
                <>
                    <div className={cl("label-row")}>
                        <Paragraph size="sm" weight="medium">Reply</Paragraph>
                        <Button size="min" variant="secondary" disabled={pending} onClick={() => copyWithToast(reply, "Reply copied.")}>
                            Copy
                        </Button>
                    </div>
                    <TextArea
                        value={reply}
                        onChange={setReply}
                        rows={4}
                        disabled={pending}
                        onKeyDown={e => {
                            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                                e.preventDefault();
                                useReply();
                            }
                        }}
                    />
                </>
            )}
        </Modal>
    );
}

export function openReplyModal(channelId: string, message: string) {
    openModal(props => <ReplyModal {...props} channelId={channelId} message={message} />);
}
