/**
 * Pure JavaScript Markdown analyser, section splitter, and tasks serializer.
 *
 * Line results are cached so edits only re-analyse changed lines. Byte offsets
 * match Pango's UTF-8 expectations; char offsets match Clutter.Text cursor indices.
 */

export const SECTION_THRESHOLD = 24 * 1024;
const MAX_SECTION_BYTES = 18 * 1024;

// Task items ("- [ ]") keep their dash
const BULLET_RE = /^([ \t]*)[-*+](?=[ \t])(?![ \t]+\[[ xX]\])/;
const CHECKBOX_RE = /^([ \t]*)[-*+][ \t]+(\[([ xX])\])(?=[ \t]|$)/;
const HEADING_RE = /^(#{1,6})([ \t]+)(.*)$/;
const QUOTE_RE = /^([ \t]*>[ \t]?)/;
const HR_RE = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

const INLINE_CODE_RE = /(`+)([^`\n]+?)\1/g;
const MD_LINK_RE = /\[([^\]\n]+)\]\((?:<([^>\n]+)>|([^)\s]+))\)/g;
const WIKI_LINK_RE = /\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g;
const BARE_URL_RE = /https?:\/\/[^\s)>\]"'`]+/g;
const BOLD_RE = /\*\*(?![\s*])(.+?)(?<![\s*])\*\*/g;
const ITALIC_RE = /(?<!\*)\*(?![\s*])(.+?)(?<![\s*])\*(?!\*)/g;
const STRIKE_RE = /~~(?![\s~])(.+?)(?<![\s~])~~/g;
const HIGHLIGHT_RE = /==(?![\s=])(.+?)(?<![\s=])==/g;

export class MarkdownParser {
    constructor() {
        this._lines = new Map();
    }

    /**
     * @param {string} rawText
     * @returns {{
     *   spans: {type: string, level: number, start: number, end: number}[],
     *   bullets: {byte: number, char: number}[],
     *   checkboxes: {byte: number, char: number, boxStartChar: number, boxEndChar: number,
     *                lineStartByte: number, lineEndByte: number, checked: boolean}[],
     *   links: {startByte: number, endByte: number, startChar: number, endChar: number,
     *           target: string, isWiki: boolean}[],
     *   fingerprint: string
     * }}
     */
    parse(rawText) {
        const text = rawText.includes('\r') ? rawText.replace(/\r/g, '') : rawText;
        const lines = text.split('\n');
        const nextCache = new Map();

        // Detect YAML frontmatter: line 0 is `---`, closed by `---` or `...`
        let frontmatterEnd = -1;
        if (lines[0] === '---') {
            for (let i = 1; i < Math.min(lines.length, 200); i++) {
                if (lines[i] === '---' || lines[i] === '...') {
                    frontmatterEnd = i;
                    break;
                }
            }
        }

        const spans = [];
        const bullets = [];
        const checkboxes = [];
        const links = [];

        let byte = 0;
        let char = 0;
        let inFence = false;
        let fenceMarker = '';
        let fp = 2166136261;

        const mix = (n) => {
            fp = Math.imul(fp ^ (n | 0), 16777619) >>> 0;
        };

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            let mode = 'normal';
            if (i <= frontmatterEnd) {
                mode = 'frontmatter';
            } else {
                const fm = line.match(FENCE_RE);
                if (fm) {
                    if (!inFence) {
                        inFence = true;
                        fenceMarker = fm[1][0];
                        mode = 'fence';
                    } else if (fm[1][0] === fenceMarker) {
                        inFence = false;
                        fenceMarker = '';
                        mode = 'fence';
                    } else {
                        mode = 'codeblock';
                    }
                } else if (inFence) {
                    mode = 'codeblock';
                }
            }

            const cacheKey = `${mode}\0${line}`;
            const info = nextCache.get(cacheKey) ?? this._lines.get(cacheKey) ?? parseLine(line, mode);
            nextCache.set(cacheKey, info);

            for (const s of info.spans) {
                const start = byte + s.start;
                const end = byte + s.end;
                spans.push({ type: s.type, level: s.level, start, end });
                mix(s.type.charCodeAt(0));
                mix(s.level);
                mix(start);
                mix(end);
            }
            if (info.bullet >= 0) {
                const b = byte + info.bullet;
                bullets.push({ byte: b, char: char + info.bullet });
                mix(66);
                mix(b);
            }
            if (info.checkbox) {
                const cb = info.checkbox;
                checkboxes.push({
                    byte: byte + cb.markerByte,
                    char: char + cb.markerChar,
                    boxStartChar: char + cb.boxStartChar,
                    boxEndChar: char + cb.boxEndChar,
                    lineStartByte: byte,
                    lineEndByte: byte + info.bytes,
                    checked: cb.checked,
                });
                mix(cb.checked ? 88 : 79);
                mix(byte + cb.markerByte);
            }
            for (const l of info.links) {
                links.push({
                    startByte: byte + l.startByte,
                    endByte: byte + l.endByte,
                    startChar: char + l.startChar,
                    endChar: char + l.endChar,
                    target: l.target,
                    isWiki: l.isWiki,
                });
                mix(76);
                mix(byte + l.startByte);
                mix(byte + l.endByte);
            }

            byte += info.bytes + 1;
            char += info.chars + 1;
        }

        this._lines = nextCache;
        return {
            spans,
            bullets,
            checkboxes,
            links,
            fingerprint: `${fp}:${spans.length}:${bullets.length}:${checkboxes.length}:${links.length}`,
        };
    }
}

function parseLine(line, mode) {
    const map = byteMap(line);
    const charMap = utf16ToCharMap(line);
    const bytes = map[line.length];
    const chars = charMap[line.length];
    const spans = [];
    const links = [];

    if (mode === 'frontmatter') {
        if (bytes > 0) spans.push({ type: 'frontmatter', level: 0, start: 0, end: bytes });
        return { spans, bullet: -1, checkbox: null, links, bytes, chars };
    }
    if (mode === 'fence') {
        if (bytes > 0) {
            spans.push({ type: 'codeblock', level: 0, start: 0, end: bytes });
            spans.push({ type: 'dim', level: 0, start: 0, end: bytes });
        }
        return { spans, bullet: -1, checkbox: null, links, bytes, chars };
    }
    if (mode === 'codeblock') {
        if (bytes > 0) spans.push({ type: 'codeblock', level: 0, start: 0, end: bytes });
        return { spans, bullet: -1, checkbox: null, links, bytes, chars };
    }

    if (HR_RE.test(line)) {
        spans.push({ type: 'hr', level: 0, start: 0, end: bytes });
        return { spans, bullet: -1, checkbox: null, links, bytes, chars };
    }

    let bullet = -1;
    let checkbox = null;
    let inlineStart = 0;

    const heading = line.match(HEADING_RE);
    if (heading && heading[3].trim().length > 0) {
        const prefixLen = heading[1].length + heading[2].length;
        spans.push({ type: 'heading', level: heading[1].length, start: 0, end: bytes });
        spans.push({ type: 'dim', level: 0, start: 0, end: map[prefixLen] });
        inlineStart = prefixLen;
    } else {
        const quote = line.match(QUOTE_RE);
        if (quote) {
            const qLen = quote[1].length;
            spans.push({ type: 'dim', level: 0, start: 0, end: map[qLen] });
            if (bytes > map[qLen])
                spans.push({ type: 'quote', level: 0, start: map[qLen], end: bytes });
            inlineStart = qLen;
        }
    }

    const cbMatch = line.match(CHECKBOX_RE);
    if (cbMatch) {
        const indentLen = cbMatch[1].length;
        const boxStart = cbMatch[0].length - 3;
        const boxEnd = cbMatch[0].length;
        const checked = cbMatch[3] === 'x' || cbMatch[3] === 'X';
        checkbox = {
            markerByte: map[indentLen],
            markerChar: charMap[indentLen],
            boxStartChar: charMap[boxStart],
            boxEndChar: charMap[boxEnd],
            checked,
        };
        if (checked) {
            const contentStart = map[boxEnd];
            if (bytes > contentStart)
                spans.push({ type: 'taskdone', level: 0, start: contentStart, end: bytes });
        }
        inlineStart = Math.max(inlineStart, boxEnd);
    } else {
        const bMatch = line.match(BULLET_RE);
        if (bMatch) {
            bullet = bMatch[1].length;
            inlineStart = Math.max(inlineStart, bullet + 1);
        }
    }

    // Track protected ranges (inline code & links) so inner formatting does not clash
    const protectedRanges = [];
    const overlaps = (start, end) =>
        protectedRanges.some(([ps, pe]) => start < pe && end > ps);

    // 1. Inline code
    INLINE_CODE_RE.lastIndex = inlineStart;
    for (let m; (m = INLINE_CODE_RE.exec(line)) !== null;) {
        const s = m.index;
        const e = s + m[0].length;
        const tickLen = m[1].length;
        protectedRanges.push([s, e]);
        spans.push({ type: 'code', level: 0, start: map[s], end: map[e] });
        spans.push({ type: 'dim', level: 0, start: map[s], end: map[s + tickLen] });
        spans.push({ type: 'dim', level: 0, start: map[e - tickLen], end: map[e] });
    }

    // 2. Markdown links [label](url)
    MD_LINK_RE.lastIndex = inlineStart;
    for (let m; (m = MD_LINK_RE.exec(line)) !== null;) {
        const s = m.index;
        const e = s + m[0].length;
        if (overlaps(s, e)) continue;
        protectedRanges.push([s, e]);
        const labelStart = s + 1;
        const labelEnd = labelStart + m[1].length;
        spans.push({ type: 'dim', level: 0, start: map[s], end: map[labelStart] });
        spans.push({ type: 'link', level: 0, start: map[labelStart], end: map[labelEnd] });
        spans.push({ type: 'dim', level: 0, start: map[labelEnd], end: map[e] });
        links.push({
            startByte: map[s],
            endByte: map[e],
            startChar: charMap[s],
            endChar: charMap[e],
            target: m[2] ?? m[3],
            isWiki: false,
        });
    }

    // 3. Obsidian wikilinks [[target]] / [[target|alias]]
    WIKI_LINK_RE.lastIndex = inlineStart;
    for (let m; (m = WIKI_LINK_RE.exec(line)) !== null;) {
        const s = m.index;
        const e = s + m[0].length;
        if (overlaps(s, e)) continue;
        protectedRanges.push([s, e]);
        const hasAlias = m[2] !== undefined;
        const labelStart = hasAlias ? s + 2 + m[1].length + 1 : s + 2;
        const labelEnd = e - 2;
        spans.push({ type: 'dim', level: 0, start: map[s], end: map[labelStart] });
        spans.push({ type: 'link', level: 0, start: map[labelStart], end: map[labelEnd] });
        spans.push({ type: 'dim', level: 0, start: map[labelEnd], end: map[e] });
        links.push({
            startByte: map[s],
            endByte: map[e],
            startChar: charMap[s],
            endChar: charMap[e],
            target: m[1].trim(),
            isWiki: true,
        });
    }

    // 4. Bare URLs
    BARE_URL_RE.lastIndex = inlineStart;
    for (let m; (m = BARE_URL_RE.exec(line)) !== null;) {
        const s = m.index;
        const e = s + m[0].length;
        if (overlaps(s, e)) continue;
        protectedRanges.push([s, e]);
        spans.push({ type: 'link', level: 0, start: map[s], end: map[e] });
        links.push({
            startByte: map[s],
            endByte: map[e],
            startChar: charMap[s],
            endChar: charMap[e],
            target: m[0],
            isWiki: false,
        });
    }

    // 5. Inline emphasis, strike & highlight (skip inside inline code only)
    const codeOnly = [];
    INLINE_CODE_RE.lastIndex = inlineStart;
    for (let m; (m = INLINE_CODE_RE.exec(line)) !== null;)
        codeOnly.push([m.index, m.index + m[0].length]);
    const inCode = (s, e) => codeOnly.some(([cs, ce]) => s < ce && e > cs);

    const addDelimited = (re, type, delimLen) => {
        re.lastIndex = inlineStart;
        for (let m; (m = re.exec(line)) !== null;) {
            const s = m.index;
            const e = s + m[0].length;
            if (inCode(s, e)) continue;
            spans.push({ type, level: 0, start: map[s + delimLen], end: map[e - delimLen] });
            spans.push({ type: 'dim', level: 0, start: map[s], end: map[s + delimLen] });
            spans.push({ type: 'dim', level: 0, start: map[e - delimLen], end: map[e] });
        }
    };

    addDelimited(BOLD_RE, 'bold', 2);
    addDelimited(ITALIC_RE, 'italic', 1);
    addDelimited(STRIKE_RE, 'strike', 2);
    addDelimited(HIGHLIGHT_RE, 'highlight', 2);

    return { spans, bullet, checkbox, links, bytes, chars };
}

/** Byte offset of each UTF-16 index of the line. */
function byteMap(line) {
    const map = [0];
    for (const c of line) {
        const cp = c.codePointAt(0);
        const next = map[map.length - 1] +
            (cp > 0xFFFF ? 4 : cp > 0x7FF ? 3 : cp > 0x7F ? 2 : 1);
        for (let i = 0; i < c.length; i++) map.push(next);
    }
    return map;
}

/** Unicode codepoint offset of each UTF-16 index of the line. */
function utf16ToCharMap(line) {
    const map = [0];
    for (const c of line) {
        const next = map[map.length - 1] + 1;
        for (let i = 0; i < c.length; i++) map.push(next);
    }
    return map;
}

/**
 * Split large Markdown text into lossless sections by `#` / `##` headings.
 * Subdivides oversized sections at paragraph boundaries (`\n\n`).
 * Invariant: `reassembleMarkdownSections(splitMarkdownSections(text)) === text`.
 *
 * @param {string} text
 * @returns {{ title: string, text: string }[]}
 */
export function splitMarkdownSections(text) {
    if (!text) return [{ title: 'Note', text: '' }];

    const lines = text.match(/[^\n]*\n|[^\n]+/g) ?? [''];
    const rawSections = [];
    let currentTitle = 'Intro';
    let currentLines = [];
    let inFence = false;
    let fenceChar = '';

    for (const line of lines) {
        const clean = line.endsWith('\n') ? line.slice(0, -1) : line;
        const fm = clean.match(FENCE_RE);
        if (fm) {
            if (!inFence) {
                inFence = true;
                fenceChar = fm[1][0];
            } else if (fm[1][0] === fenceChar) {
                inFence = false;
                fenceChar = '';
            }
        }
        const h = !inFence ? clean.match(/^(#{1,2})\s+(.+)$/) : null;
        if (h && currentLines.length > 0) {
            rawSections.push({ title: currentTitle, text: currentLines.join('') });
            currentTitle = h[2].trim();
            currentLines = [line];
        } else {
            if (h && currentLines.length === 0)
                currentTitle = h[2].trim();
            currentLines.push(line);
        }
    }
    if (currentLines.length > 0)
        rawSections.push({ title: currentTitle, text: currentLines.join('') });

    const encoder = new TextEncoder();
    const out = [];
    for (const sec of rawSections) {
        if (encoder.encode(sec.text).length <= MAX_SECTION_BYTES) {
            out.push(sec);
            continue;
        }
        // Subdivide cleanly on blank lines while preserving exact characters
        const parts = sec.text.split(/(\n{2,})/);
        let chunk = '';
        let chunkBytes = 0;
        let partIdx = 1;
        for (const piece of parts) {
            const pBytes = encoder.encode(piece).length;
            if (chunk && chunkBytes + pBytes > MAX_SECTION_BYTES) {
                out.push({ title: `${sec.title} (${partIdx++})`, text: chunk });
                chunk = piece;
                chunkBytes = pBytes;
            } else {
                chunk += piece;
                chunkBytes += pBytes;
            }
        }
        if (chunk)
            out.push({ title: partIdx > 1 ? `${sec.title} (${partIdx})` : sec.title, text: chunk });
    }
    return out.length ? out : [{ title: 'Note', text }];
}

export function reassembleMarkdownSections(sections) {
    return sections.map(s => s.text).join('');
}

const MD_TASK_LINE_RE = /^([ \t]*[-*+][ \t]+)\[([ xX])\](?:[ \t](.*)|([ \t]*))$/;

/**
 * Extract Markdown checklist lines (`- [ ] ...` / `- [x] ...`) into QuickNotes'
 * internal task format (`'text'` or `'[x] text'`).
 */
export function parseMarkdownTasks(text) {
    if (!text) return [];
    const normalized = text.includes('\r') ? text.replace(/\r/g, '') : text;
    const tasks = [];
    for (const line of normalized.split('\n')) {
        const m = line.match(MD_TASK_LINE_RE);
        if (!m) continue;
        const done = m[2] === 'x' || m[2] === 'X';
        const body = m[3] ?? '';
        tasks.push((done ? '[x] ' : '') + body);
    }
    return tasks;
}

/**
 * Write modified task list strings back into original Markdown text,
 * preserving all non-task lines (frontmatter, headings, comments).
 */
export function serializeMarkdownTasks(originalText, tasks) {
    const normalized = (originalText || '').includes('\r')
        ? originalText.replace(/\r/g, '')
        : (originalText || '');
    const lines = normalized === '' ? [] : normalized.split('\n');
    const trailingNewline = normalized.endsWith('\n');
    if (trailingNewline) lines.pop();

    const taskPositions = [];
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(MD_TASK_LINE_RE);
        if (m) taskPositions.push({ idx: i, prefix: m[1] });
    }

    const formatTask = (raw, prefix = '- ') => {
        const done = raw.startsWith('[x] ');
        const body = done ? raw.slice(4) : raw;
        return `${prefix}[${done ? 'x' : ' '}] ${body}`;
    };

    const result = [...lines];
    const common = Math.min(taskPositions.length, tasks.length);

    for (let i = 0; i < common; i++) {
        const { idx, prefix } = taskPositions[i];
        result[idx] = formatTask(tasks[i], prefix);
    }

    if (tasks.length > taskPositions.length) {
        const extra = tasks.slice(taskPositions.length).map(t => formatTask(t, '- '));
        if (taskPositions.length > 0) {
            const insertAt = taskPositions[taskPositions.length - 1].idx + 1;
            result.splice(insertAt, 0, ...extra);
        } else {
            result.push(...extra);
        }
    } else if (taskPositions.length > tasks.length) {
        for (let i = taskPositions.length - 1; i >= tasks.length; i--)
            result.splice(taskPositions[i].idx, 1);
    }

    const joined = result.join('\n');
    return trailingNewline || (normalized === '' && joined !== '') ? `${joined}\n` : joined;
}
