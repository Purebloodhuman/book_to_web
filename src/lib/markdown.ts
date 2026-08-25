/**
 * A deliberately small Markdown subset.
 *
 * Section bodies are written by a model transcribing a PDF, so they only ever
 * contain paragraphs, lists, tables, emphasis and the `{{v:N}}` gloss token.
 * Parsing that ourselves into an AST — which the reader renders as React
 * elements — means no HTML is ever interpolated, so untrusted book text cannot
 * become markup.
 */

export type Inline =
  | { type: 'text'; value: string }
  | { type: 'strong'; children: Inline[] }
  | { type: 'em'; children: Inline[] }
  | { type: 'underline'; children: Inline[] }
  | { type: 'code'; value: string }
  | { type: 'gloss'; marker: string };

export type Block =
  | { type: 'heading'; level: number; children: Inline[] }
  | { type: 'paragraph'; children: Inline[] }
  | { type: 'list'; ordered: boolean; items: Inline[][] }
  | { type: 'table'; header: Inline[][]; rows: Inline[][][] }
  | { type: 'quote'; children: Inline[] }
  | { type: 'rule' };

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === '') {
      i++;
      continue;
    }

    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
      blocks.push({ type: 'rule' });
      i++;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({
        type: 'heading',
        level: heading[1].length,
        children: parseInline(heading[2].trim()),
      });
      i++;
      continue;
    }

    // A table needs a delimiter row directly under the header.
    if (line.includes('|') && isDelimiterRow(lines[i + 1] ?? '')) {
      const header = splitRow(line);
      const rows: Inline[][][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(splitRow(lines[i]).map(parseInline));
        i++;
      }
      blocks.push({ type: 'table', header: header.map(parseInline), rows });
      continue;
    }

    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+/;
    if (bullet.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items: Inline[][] = [];
      while (i < lines.length && bullet.test(lines[i])) {
        let text = lines[i].replace(bullet, '');
        i++;
        // Fold continuation lines into the item they belong to.
        while (
          i < lines.length &&
          lines[i].trim() !== '' &&
          !bullet.test(lines[i]) &&
          /^\s{2,}/.test(lines[i])
        ) {
          text += ' ' + lines[i].trim();
          i++;
        }
        items.push(parseInline(text.trim()));
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const parts: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        parts.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'quote', children: parseInline(parts.join(' ').trim()) });
      continue;
    }

    const paragraph: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !bullet.test(lines[i]) &&
      !/^#{1,6}\s/.test(lines[i]) &&
      !/^\s*>/.test(lines[i]) &&
      !(lines[i].includes('|') && isDelimiterRow(lines[i + 1] ?? ''))
    ) {
      paragraph.push(lines[i].trim());
      i++;
    }
    if (paragraph.length > 0) {
      blocks.push({ type: 'paragraph', children: parseInline(paragraph.join(' ')) });
    }
  }

  return blocks;
}

function isDelimiterRow(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());
}

/**
 * Ordered so the first match wins at each position.
 *
 * A small set of HTML tags is recognised alongside the Markdown, because
 * exercises routinely say "replace the underlined words" and the model marks
 * them the way the page does — with `<u>`. Matches become elements we build
 * ourselves, so no HTML is ever interpreted: anything not on this list stays
 * literal text rather than becoming markup.
 */
const INLINE_PATTERN =
  /(<u>[\s\S]*?<\/u>)|(<(?:strong|b)>[\s\S]*?<\/(?:strong|b)>)|(<(?:em|i)>[\s\S]*?<\/(?:em|i)>)|(\{\{v:[^}]+\}\})|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\n]+\*)|(_[^_\n]+_)|(`[^`]+`)/;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let rest = text;

  while (rest.length > 0) {
    const match = INLINE_PATTERN.exec(rest);
    if (!match || match.index === undefined) {
      out.push({ type: 'text', value: rest });
      break;
    }

    if (match.index > 0) {
      out.push({ type: 'text', value: rest.slice(0, match.index) });
    }

    const token = match[0];
    const tag = /^<(u|strong|b|em|i)>([\s\S]*)<\/\1>$/.exec(token);

    if (tag) {
      const [, name, inner] = tag;
      const type =
        name === 'u' ? 'underline' : name === 'strong' || name === 'b' ? 'strong' : 'em';
      out.push({ type, children: parseInline(inner) });
    } else if (token.startsWith('{{v:')) {
      out.push({ type: 'gloss', marker: token.slice(4, -2).trim() });
    } else if (token.startsWith('**') || token.startsWith('__')) {
      out.push({ type: 'strong', children: parseInline(token.slice(2, -2)) });
    } else if (token.startsWith('`')) {
      out.push({ type: 'code', value: token.slice(1, -1) });
    } else {
      out.push({ type: 'em', children: parseInline(token.slice(1, -1)) });
    }

    rest = rest.slice(match.index + token.length);
  }

  return out.filter((n) => n.type !== 'text' || n.value !== '');
}
