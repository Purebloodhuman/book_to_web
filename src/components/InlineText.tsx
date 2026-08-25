import { Fragment, type ReactNode } from 'react';
import { parseInline, type Inline } from '@/lib/markdown';

/**
 * A single run of book text: exercise instructions, a question, a word bank.
 *
 * These carry the page's own emphasis — most importantly the underline in
 * "replace the underlined words", which is the whole point of the exercise and
 * meaningless once flattened. Rendering goes through the same parser the
 * reader uses, so the markup is rebuilt as React elements rather than
 * interpreted as HTML.
 */
export function InlineText({ text }: { text: string }) {
  return <>{render(parseInline(text))}</>;
}

function render(nodes: Inline[]): ReactNode[] {
  return nodes.map((node, i) => {
    switch (node.type) {
      case 'text':
        return <Fragment key={i}>{node.value}</Fragment>;
      case 'strong':
        return <strong key={i}>{render(node.children)}</strong>;
      case 'em':
        return <em key={i}>{render(node.children)}</em>;
      case 'underline':
        return (
          <u key={i} className="underline decoration-from-font underline-offset-2">
            {render(node.children)}
          </u>
        );
      case 'code':
        return (
          <code key={i} className="rounded bg-sunken px-1 py-0.5 font-mono text-[0.9em]">
            {node.value}
          </code>
        );
      // A gloss marker belongs to a section body, where the vocabulary list
      // gives it meaning. Loose in an exercise it would point at nothing.
      case 'gloss':
        return null;
    }
  });
}
