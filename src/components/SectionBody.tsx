'use client';

import { Fragment, type ReactNode } from 'react';
import { parseMarkdown, type Block, type Inline } from '@/lib/markdown';
import type { VocabRow } from '@/lib/data';

interface Props {
  body: string;
  vocab: VocabRow[];
  activeMarker: string | null;
  onGlossActivate: (marker: string) => void;
}

/**
 * Renders a section's prose with its glossed words made interactive.
 *
 * The stored body marks a gloss with `{{v:3}}` *after* the term it annotates,
 * because that is where the printed superscript sits. To make the word itself
 * clickable we look back at the text just emitted and peel off a trailing
 * occurrence of the vocab term — so "equality of opportunity{{v:1}}" underlines
 * the phrase, not an orphaned marker.
 */
export function SectionBody({ body, vocab, activeMarker, onGlossActivate }: Props) {
  const byMarker = new Map(vocab.filter((v) => v.marker).map((v) => [v.marker!, v]));
  const blocks = parseMarkdown(body);

  return (
    <div className="prose-reader">
      {blocks.map((block, i) => (
        <Fragment key={i}>{renderBlock(block, byMarker, activeMarker, onGlossActivate)}</Fragment>
      ))}
    </div>
  );
}

type Handlers = (marker: string) => void;
type Lookup = Map<string, VocabRow>;

function renderBlock(
  block: Block,
  vocab: Lookup,
  active: string | null,
  onActivate: Handlers,
): ReactNode {
  const inline = (nodes: Inline[]) => renderInlines(nodes, vocab, active, onActivate);

  switch (block.type) {
    case 'heading': {
      const level = Math.min(Math.max(block.level, 2), 5);
      const Tag = `h${level}` as 'h2' | 'h3' | 'h4' | 'h5';
      return (
        <Tag className="mt-6 mb-2 font-sans text-sm font-semibold tracking-wide text-muted uppercase">
          {inline(block.children)}
        </Tag>
      );
    }
    case 'paragraph':
      return <p>{inline(block.children)}</p>;
    case 'quote':
      return (
        <blockquote className="my-4 border-l-2 border-rule-strong pl-4 text-muted italic">
          {inline(block.children)}
        </blockquote>
      );
    case 'rule':
      return <hr className="my-6 border-rule" />;
    case 'list': {
      const Tag = block.ordered ? 'ol' : 'ul';
      return (
        <Tag>
          {block.items.map((item, i) => (
            <li key={i}>{inline(item)}</li>
          ))}
        </Tag>
      );
    }
    case 'table':
      return (
        <div className="my-5 overflow-x-auto">
          <table>
            <thead>
              <tr>
                {block.header.map((cell, i) => (
                  <th key={i}>{inline(cell)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>{inline(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function renderInlines(
  nodes: Inline[],
  vocab: Lookup,
  active: string | null,
  onActivate: Handlers,
): ReactNode[] {
  const out: ReactNode[] = [];

  const pushText = (value: string) => {
    if (value !== '') out.push(value);
  };

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];

    if (node.type === 'gloss') {
      const item = vocab.get(node.marker);
      if (!item) continue;

      // Try to reclaim the term from the text we just emitted.
      let term = '';
      const last = out[out.length - 1];
      if (typeof last === 'string') {
        const stripped = stripTrailingTerm(last, item.term);
        if (stripped) {
          out[out.length - 1] = stripped.before;
          if (stripped.before === '') out.pop();
          term = stripped.match;
        }
      }

      out.push(
        <GlossMark
          key={`g-${node.marker}-${i}`}
          item={item}
          text={term}
          active={active === node.marker}
          onActivate={onActivate}
        />,
      );
      continue;
    }

    switch (node.type) {
      case 'text':
        pushText(node.value);
        break;
      case 'code':
        out.push(
          <code
            key={`c-${i}`}
            className="rounded bg-sunken px-1 py-0.5 font-mono text-[0.9em]"
          >
            {node.value}
          </code>,
        );
        break;
      case 'strong':
        out.push(
          <strong key={`s-${i}`}>
            {renderInlines(node.children, vocab, active, onActivate)}
          </strong>,
        );
        break;
      case 'em':
        out.push(
          <em key={`e-${i}`}>{renderInlines(node.children, vocab, active, onActivate)}</em>,
        );
        break;
      case 'underline':
        out.push(
          <u key={`u-${i}`} className="underline decoration-from-font underline-offset-2">
            {renderInlines(node.children, vocab, active, onActivate)}
          </u>,
        );
        break;
    }
  }

  return out;
}

/**
 * Peel a trailing occurrence of `term` off `text`.
 *
 * The book's prose inflects its target words ("perceives" for the entry
 * "perceive"), so an exact match is not enough; we also try progressively
 * shorter stems before giving up and letting the marker stand alone.
 */
function stripTrailingTerm(
  text: string,
  term: string,
): { before: string; match: string } | null {
  const cleaned = term.trim();
  if (!cleaned) return null;

  const candidates = [cleaned];
  // Allow the printed form to carry an inflection the headword does not.
  const stem = cleaned.replace(/(ing|ed|es|s|e)$/i, '');
  if (stem.length >= 4 && stem !== cleaned) candidates.push(stem);

  for (const candidate of candidates) {
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Trailing position only, optionally followed by an inflection.
    const re = new RegExp(`(${escaped}[a-z]{0,3})\\s*$`, 'i');
    const match = re.exec(text);
    if (match) {
      return { before: text.slice(0, match.index), match: match[1] };
    }
  }

  return null;
}

function GlossMark({
  item,
  text,
  active,
  onActivate,
}: {
  item: VocabRow;
  text: string;
  active: boolean;
  onActivate: Handlers;
}) {
  // With no reclaimed text there is nothing to underline, so show the marker
  // alone rather than an invisible hit target.
  const label = text || item.term;

  return (
    <span
      role="button"
      tabIndex={0}
      id={`gloss-${item.marker}`}
      data-active={active}
      className="gloss"
      title={item.definition}
      aria-label={`${item.term}: ${item.definition}`}
      onClick={() => onActivate(item.marker!)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onActivate(item.marker!);
        }
      }}
    >
      {label}
      <span className="gloss-marker">{item.marker}</span>
    </span>
  );
}
