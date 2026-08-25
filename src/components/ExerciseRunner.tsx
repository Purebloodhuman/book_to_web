'use client';

import { useState, useTransition } from 'react';
import { AnswerKeyEditor, EditableField, EditToggle } from './Editable';
import { InlineText } from './InlineText';
import type { AttemptRow, ExerciseRow, QuestionRow } from '@/lib/data';

interface Feedback {
  verdict: 'correct' | 'partial' | 'incorrect';
  score: number;
  feedback: string;
  corrected: string | null;
}

const KIND_LABEL: Record<string, string> = {
  fill_blank: 'Fill the gap',
  correct_error: 'Correct the error',
  rewrite: 'Rewrite',
  match: 'Match',
  multiple_choice: 'Choose',
  short_answer: 'Short answer',
  other: 'Practice',
};

export function ExerciseRunner({
  exercises,
  attempts,
  isOwner = false,
}: {
  exercises: ExerciseRow[];
  attempts: Record<string, AttemptRow>;
  isOwner?: boolean;
}) {
  const [editing, setEditing] = useState(false);

  if (exercises.length === 0) {
    return (
      <p className="rounded-lg border border-rule bg-surface p-6 text-muted">
        No exercises were found for this chapter.
      </p>
    );
  }

  return (
    <div className="space-y-10">
      {isOwner && (
        <div className="flex items-center justify-end gap-3">
          {editing && (
            <span className="text-xs text-muted">
              Answer keys open one at a time, so practice stays honest.
            </span>
          )}
          <EditToggle editing={editing} onChange={setEditing} />
        </div>
      )}

      {exercises.map((exercise) => (
        <ExerciseCard
          key={exercise.id}
          exercise={exercise}
          attempts={attempts}
          canEdit={editing}
        />
      ))}
    </div>
  );
}

function ExerciseCard({
  exercise,
  attempts,
  canEdit,
}: {
  exercise: ExerciseRow;
  attempts: Record<string, AttemptRow>;
  canEdit: boolean;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-rule bg-surface">
      <header className="border-b border-rule bg-sunken/60 px-5 py-4">
        <div className="mb-1.5 flex items-center gap-2">
          {exercise.label && (
            <span className="font-mono text-xs font-bold text-accent">{exercise.label}</span>
          )}
          <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[0.68rem] font-semibold tracking-wide text-accent uppercase">
            {KIND_LABEL[exercise.kind] ?? 'Practice'}
          </span>
        </div>
        <p className="text-[0.95rem] leading-relaxed text-ink">
          <EditableField
            type="exercise"
            id={exercise.id}
            field="instructions"
            value={exercise.instructions}
            multiline
            canEdit={canEdit}
            label="these instructions"
            display={<InlineText text={exercise.instructions} />}
          />
        </p>
      </header>

      {exercise.preamble && (
        <div className="border-b border-rule bg-paper px-5 py-4">
          <pre className="font-serif text-[0.9rem] leading-relaxed whitespace-pre-wrap text-muted">
            <InlineText text={exercise.preamble} />
          </pre>
        </div>
      )}

      <ol className="divide-y divide-rule">
        {exercise.questions.map((question, i) => (
          <QuestionItem
            key={question.id}
            question={question}
            number={question.label ?? String(i + 1)}
            previous={attempts[question.id]}
            canEdit={canEdit}
          />
        ))}
      </ol>
    </section>
  );
}

function QuestionItem({
  question,
  number,
  previous,
  canEdit,
}: {
  question: QuestionRow;
  number: string;
  previous?: AttemptRow;
  canEdit: boolean;
}) {
  const [answer, setAnswer] = useState(previous?.answer ?? '');
  const [feedback, setFeedback] = useState<Feedback | null>(
    previous
      ? {
          verdict: previous.verdict,
          score: previous.score,
          feedback: previous.feedback ?? '',
          corrected: previous.corrected,
        }
      : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const submit = () => {
    if (answer.trim() === '' || pending) return;
    setError(null);

    startTransition(async () => {
      try {
        const res = await fetch('/api/grade', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ questionId: question.id, answer }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? 'Marking failed');
        setFeedback(data as Feedback);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Marking failed');
      }
    });
  };

  const isLong = question.prompt.length > 90 || !question.choices;

  return (
    <li className="px-5 py-4">
      <div className="flex gap-3">
        <span className="mt-0.5 w-5 shrink-0 text-right font-mono text-xs text-faint">
          {number}
        </span>

        <div className="min-w-0 flex-1">
          <p className="font-serif text-[0.98rem] leading-relaxed text-ink">
            <EditableField
              type="question"
              id={question.id}
              field="prompt"
              value={question.prompt}
              multiline
              canEdit={canEdit}
              label="this question"
              display={<InlineText text={question.prompt} />}
            />
          </p>

          {canEdit && <AnswerKeyEditor questionId={question.id} canEdit={canEdit} />}

          {question.choices ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {question.choices.map((choice) => (
                <button
                  key={choice}
                  type="button"
                  onClick={() => setAnswer(choice)}
                  className={`rounded-lg border px-3 py-1.5 text-sm transition-colors ${
                    answer === choice
                      ? 'border-accent bg-accent-soft text-accent'
                      : 'border-rule text-muted hover:border-rule-strong hover:text-ink'
                  }`}
                >
                  {choice}
                </button>
              ))}
            </div>
          ) : (
            <textarea
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              onKeyDown={(e) => {
                // Enter submits a one-liner; long-form answers need the button
                // so a line break stays possible.
                if (e.key === 'Enter' && !e.shiftKey && !isLong) {
                  e.preventDefault();
                  submit();
                }
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  submit();
                }
              }}
              rows={isLong ? 2 : 1}
              placeholder="Your answer"
              spellCheck={false}
              className="mt-3 w-full resize-y rounded-lg border border-rule bg-paper px-3 py-2 font-serif text-[0.95rem] text-ink placeholder:text-faint focus:border-accent focus:ring-1 focus:ring-accent focus:outline-none"
            />
          )}

          <div className="mt-2.5 flex items-center gap-3">
            <button
              type="button"
              onClick={submit}
              disabled={pending || answer.trim() === ''}
              className="rounded-lg bg-ink px-3.5 py-1.5 text-sm font-medium text-paper transition-opacity disabled:opacity-35"
            >
              {pending ? 'Marking…' : feedback ? 'Check again' : 'Check'}
            </button>
            {!question.hasKey && (
              <span className="text-xs text-faint">
                No printed answer — marked by the tutor model
              </span>
            )}
          </div>

          {error && (
            <p className="mt-2.5 rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad">{error}</p>
          )}

          {feedback && <FeedbackPanel feedback={feedback} />}
        </div>
      </div>
    </li>
  );
}

function FeedbackPanel({ feedback }: { feedback: Feedback }) {
  const tone =
    feedback.verdict === 'correct'
      ? { bg: 'bg-ok-soft', fg: 'text-ok', label: 'Correct' }
      : feedback.verdict === 'partial'
        ? { bg: 'bg-warn-soft', fg: 'text-warn', label: 'Almost' }
        : { bg: 'bg-bad-soft', fg: 'text-bad', label: 'Not yet' };

  return (
    <div className={`mt-3 rounded-lg ${tone.bg} px-3.5 py-3`}>
      <p className={`mb-1 text-xs font-bold tracking-wide uppercase ${tone.fg}`}>
        {tone.label}
      </p>
      <p className="text-sm leading-relaxed text-ink">{feedback.feedback}</p>
      {feedback.corrected && (
        <p className="mt-2 border-t border-current/15 pt-2 text-sm text-ink">
          <span className="font-semibold">Model answer: </span>
          <span className="font-serif">{feedback.corrected}</span>
        </p>
      )}
    </div>
  );
}
