/**
 * Finds the Markdown to style in a note, line by line.
 *
 * Results are remembered per line, so after an edit only the lines that
 * changed are analysed. Offsets are in bytes, as Pango needs them.
 */
const RULES = [
    { type: 'heading', re: /^(#{1,3})\s+.*[^\s].*$/g },
    { type: 'bold',    re: /\*\*(.+?)\*\*/g },
    { type: 'italic',  re: /(?<!\*)\*(?![\s*])(.+?)(?<!\*)\*(?!\*)/g },
    { type: 'code',    re: /`([^`]+)`/g },
    { type: 'strike',  re: /~~(.+?)~~/g },
];
// Task items ("- [ ]") keep their dash
const BULLET = /^([ \t]*)[-*+](?=[ \t])(?![ \t]+\[[ xX]\])/;

export class MarkdownParser {
    constructor() {
        this._lines = new Map();
    }

    /**
     * @returns {{spans: {type, level, start, end}[], bullets: {byte, char}[]}}
     */
    parse(text) {
        const lines = new Map();
        const spans = [];
        const bullets = [];
        let byte = 0;
        let char = 0;

        for (const line of text.split('\n')) {
            const info = lines.get(line) ?? this._lines.get(line) ?? parseLine(line);
            lines.set(line, info);

            for (const { type, level, start, end } of info.spans)
                spans.push({ type, level, start: byte + start, end: byte + end });
            if (info.bullet >= 0)
                bullets.push({ byte: byte + info.bullet, char: char + info.bullet });

            byte += info.bytes + 1;
            char += info.chars + 1;
        }

        // Forget lines that are no longer in the note
        this._lines = lines;
        return { spans, bullets };
    }
}

function parseLine(line) {
    const map = byteMap(line);
    const spans = [];
    for (const { type, re } of RULES) {
        for (const m of line.matchAll(re)) {
            spans.push({
                type,
                level: type === 'heading' ? m[1].length : 0,
                start: map[m.index],
                end: map[m.index + m[0].length],
            });
        }
    }
    // Only spaces precede the marker, so bytes and characters match
    const bullet = line.match(BULLET)?.[1].length ?? -1;
    return { spans, bullet, bytes: map[line.length], chars: [...line].length };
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
