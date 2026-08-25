'use client';

import { useCallback, useRef, useState } from 'react';
import { SectionBody } from './SectionBody';
import { EditableField, EditToggle } from './Editable';
import type { SectionRow, VocabRow } from '@/lib/data';

/**
 * One chapter's teaching content: each lettered section shows its prose with
 * the words it glosses listed alongside, mirroring the printed page. Selecting
 * a word in either column highlights it in the other.
 */
export function ChapterReader({
  sections,
  isOwner = false,
}: {
  sections: SectionRow[];
  isOwner?: boolean;
}) {
  const [canEdit, setCanEdit] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const listRefs = useRef<Record<string, HTMLLIElement | null>>({});

  const activateFromProse = useCallback((marker: string) => {
    setActive(marker);
    listRefs.current[marker]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, []);

  const activateFromList = useCallback((marker: string) => {
    setActive(marker);
    document
      .getElementById(`gloss-${marker}`)
      ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, []);

  if (sections.length === 0) {
    return (
      <p className="rounded-lg border border-rule bg-surface p-6 text-muted">
        This chapter has no teaching sections — it may be an exercises-only unit.
      </p>
    );
  }

  return (
    <div className="space-y-12">
      {isOwner && (
        <div className="flex justify-end">
          <EditToggle editing={canEdit} onChange={setCanEdit} />
        </div>
      )}

      {sections.map((section) => (
        <section key={section.id} className="scroll-mt-24" id={`section-${section.label ?? section.idx}`}>
          <header className="mb-4 flex items-baseline gap-3 border-b border-rule pb-2">
            {section.label && (
              <span className="flex size-7 shrink-0 items-center justify-center rounded bg-accent-soft font-sans text-sm font-bold text-accent">
                {section.label}
              </span>
            )}
            <h2 className="font-serif text-xl font-semibold text-ink">
              {section.title ?? 'Section'}
            </h2>
          </header>

          <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_18rem] lg:gap-10">
            <div>
              <EditableField
                type="section"
                id={section.id}
                field="body"
                value={section.body}
                multiline
                canEdit={canEdit}
                label="this section's text"
                display={
                  <SectionBody
                    body={section.body}
                    vocab={section.vocab}
                    activeMarker={active}
                    onGlossActivate={activateFromProse}
                  />
                }
              />

              {section.note && (
                <aside className="mt-6 rounded-lg border border-accent/25 bg-accent-soft/60 p-4">
                  <p className="mb-1 font-sans text-xs font-semibold tracking-wide text-accent uppercase">
                    Language help
                  </p>
                  <p className="font-serif text-[0.95rem] leading-relaxed text-ink">
                    {section.note}
                  </p>
                </aside>
              )}
            </div>

            <VocabList
              items={section.vocab}
              canEdit={canEdit}
              active={active}
              onActivate={activateFromList}
              register={(marker, el) => {
                listRefs.current[marker] = el;
              }}
            />
          </div>
        </section>
      ))}
    </div>
  );
}

function VocabList({
  items,
  canEdit,
  active,
  onActivate,
  register,
}: {
  items: VocabRow[];
  canEdit: boolean;
  active: string | null;
  onActivate: (marker: string) => void;
  register: (marker: string, el: HTMLLIElement | null) => void;
}) {
  if (items.length === 0) return <div aria-hidden />;

  return (
    <aside className="lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:self-start lg:overflow-y-auto">
      <h3 className="mb-3 font-sans text-xs font-semibold tracking-wider text-faint uppercase">
        Vocabulary · {items.length}
      </h3>
      <ol className="space-y-1 border-l border-rule pl-3 lg:border-l-0 lg:pl-0">
        {items.map((item) => {
          const isActive = active !== null && item.marker === active;
          return (
            <li
              key={item.id}
              ref={(el) => register(item.marker ?? item.id, el)}
              className={`rounded-md px-2 py-1.5 transition-colors ${
                isActive ? 'bg-gloss-soft' : 'hover:bg-sunken'
              }`}
            >
              <div
                role={canEdit ? undefined : 'button'}
                tabIndex={canEdit ? undefined : 0}
                className="w-full text-left"
                onClick={() => !canEdit && item.marker && onActivate(item.marker)}
              >
                <span className="flex gap-1.5">
                  {item.marker && (
                    <span className="mt-0.5 shrink-0 font-mono text-[0.65rem] font-semibold text-gloss">
                      {item.marker}
                    </span>
                  )}
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold text-ink">
                      <EditableField
                        type="vocab"
                        id={item.id}
                        field="term"
                        value={item.term}
                        canEdit={canEdit}
                        label="this word"
                      />
                      {item.part_of_speech && (
                        <span className="ml-1.5 font-normal text-faint italic">
                          {item.part_of_speech}
                        </span>
                      )}
                    </span>
                    <span className="block text-[0.8rem] leading-snug text-muted">
                      <EditableField
                        type="vocab"
                        id={item.id}
                        field="definition"
                        value={item.definition}
                        multiline
                        canEdit={canEdit}
                        label="this definition"
                      />
                    </span>
                  </span>
                </span>
              </div>
            </li>
          );
        })}
      </ol>
    </aside>
  );
}
