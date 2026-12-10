/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { GrammarMatch } from "./types";

export interface Fix {
    offset: number;
    length: number;
    value: string;
}

const TOKEN = /[\p{L}\p{N}'’]+|\s+|[^\p{L}\p{N}\s]/gu;
const WORD_BEFORE = /[\p{L}\p{N}'’]+$/u;
const WORD_AFTER = /^[\p{L}\p{N}'’]+/u;
const STARTS_WITH_WORD = /^[\p{L}\p{N}]/u;

/** Turns the AI's fixed message into LanguageTool-style matches, so each change can be reviewed on its own */
export function diff(original: string, fixed: string) {
    if (original === fixed) return [];

    const a = original.match(TOKEN) ?? [];
    const b = fixed.match(TOKEN) ?? [];

    // Trim identical leading and trailing tokens so the LCS table only covers the changed region
    let startIdx = 0;
    let prefixOffset = 0;
    const minLen = Math.min(a.length, b.length);
    while (startIdx < minLen && a[startIdx] === b[startIdx]) {
        prefixOffset += a[startIdx++].length;
    }

    let aEnd = a.length;
    let bEnd = b.length;
    while (aEnd > startIdx && bEnd > startIdx && a[aEnd - 1] === b[bEnd - 1]) {
        aEnd--;
        bEnd--;
    }

    const m = aEnd - startIdx;
    const n = bEnd - startIdx;
    const stride = n + 1;
    // Flat DP table: one contiguous allocation instead of m + 1 separate typed arrays
    const lcs = m < 65535 && n < 65535
        ? new Uint16Array((m + 1) * stride)
        : new Uint32Array((m + 1) * stride);

    for (let i = m - 1; i >= 0; i--) {
        const ai = a[startIdx + i];
        const row = i * stride;
        const nextRow = row + stride;
        for (let j = n - 1; j >= 0; j--) {
            if (ai === b[startIdx + j]) {
                lcs[row + j] = lcs[nextRow + j + 1] + 1;
            } else {
                const down = lcs[nextRow + j];
                const right = lcs[row + j + 1];
                lcs[row + j] = down > right ? down : right;
            }
        }
    }

    const matches: GrammarMatch[] = [];
    let i = 0;
    let j = 0;
    let offset = prefixOffset;

    while (i < m || j < n) {
        if (i < m && j < n && a[startIdx + i] === b[startIdx + j]) {
            offset += a[startIdx + i].length;
            i++;
            j++;
            continue;
        }

        const start = offset;
        let value = "";
        while ((i < m || j < n) && !(i < m && j < n && a[startIdx + i] === b[startIdx + j])) {
            if (j < n && (i === m || lcs[i * stride + j + 1] >= lcs[(i + 1) * stride + j])) {
                value += b[startIdx + j++];
            } else {
                offset += a[startIdx + i++].length;
            }
        }

        const last = matches.at(-1);
        const gap = last ? original.slice(last.offset + last.length, start) : "";

        // join changes that are only separated by spaces, so "flash lite" -> "Flash Lite" is one change
        if (last && !gap.trim()) {
            last.replacements[0].value += gap + value;
            last.length = offset - last.offset;
        } else {
            matches.push({ message: "", offset: start, length: offset - start, replacements: [{ value }] });
        }
    }

    // a lone "." or "," is hard to read, so show punctuation changes, additions and removals together with the word they touch
    matches.forEach((match, k) => {
        const fix = match.replacements[0];
        if (STARTS_WITH_WORD.test(original.slice(match.offset, match.offset + match.length)) && STARTS_WITH_WORD.test(fix.value)) return;

        const previousEnd = k ? matches[k - 1].offset + matches[k - 1].length : 0;
        const before = WORD_BEFORE.exec(original.slice(previousEnd, match.offset))?.[0];
        if (before) {
            match.offset -= before.length;
            match.length += before.length;
            fix.value = before + fix.value;
            return;
        }

        const after = WORD_AFTER.exec(original.slice(match.offset + match.length, matches[k + 1]?.offset))?.[0];
        if (after) {
            match.length += after.length;
            fix.value += after;
        }
    });

    return matches;
}

export function applyFixes(text: string, fixes: Fix[]) {
    let end = text.length;

    for (const { offset, length, value } of fixes.toSorted((a, b) => b.offset - a.offset)) {
        // LanguageTool can return overlapping matches, skip the ones that collide with an applied fix
        if (offset + length > end) continue;

        text = text.slice(0, offset) + value + text.slice(offset + length);
        end = offset;
    }

    return text;
}
