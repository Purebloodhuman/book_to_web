-- ============================================================================
-- book_to_web : schema
-- Generic hierarchy that any workbook-style book maps onto:
--   book > part (optional) > chapter > section (A/B/C) + exercises > questions
-- Run this in the Supabase SQL editor, or `supabase db push`.
-- ============================================================================

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------- profiles
create table if not exists profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  email        text,
  display_name text,
  is_admin     boolean not null default false,
  created_at   timestamptz not null default now()
);

-- Every new auth user gets a profile row.
create or replace function handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $fn$
begin
  insert into public.profiles (id, email, display_name)
  values (new.id, new.email, split_part(coalesce(new.email, ''), '@', 1))
  on conflict (id) do nothing;
  return new;
end;
$fn$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();

-- The trigger only fires for accounts created after it exists. Anyone who
-- signed in while the project was still being set up already has an
-- auth.users row and no profile, and every write would then fail on a
-- foreign key. Backfill them; safe to re-run.
insert into public.profiles (id, email, display_name)
select u.id, u.email, split_part(coalesce(u.email, ''), '@', 1)
from auth.users u
on conflict (id) do nothing;

-- ---------------------------------------------------------------- enums
do $do$ begin
  create type book_visibility as enum ('private', 'public');
exception when duplicate_object then null; end $do$;

do $do$ begin
  create type ingest_status as enum ('uploaded', 'extracting', 'structuring', 'ready', 'failed');
exception when duplicate_object then null; end $do$;

do $do$ begin
  create type exercise_kind as enum (
    'fill_blank',      -- gap in a sentence
    'correct_error',   -- fix the wrong word / usage
    'rewrite',         -- rephrase using target vocabulary
    'match',           -- pair items from two columns
    'multiple_choice',
    'short_answer',    -- open question
    'other'
  );
exception when duplicate_object then null; end $do$;

do $do$ begin
  create type verdict as enum ('correct', 'partial', 'incorrect');
exception when duplicate_object then null; end $do$;

-- ---------------------------------------------------------------- books
create table if not exists books (
  id           uuid primary key default gen_random_uuid(),
  owner_id     uuid references profiles (id) on delete cascade,   -- null => curated / shared
  title        text not null,
  author       text,
  slug         text unique,
  visibility   book_visibility not null default 'private',
  status       ingest_status not null default 'uploaded',
  storage_path text,                    -- path inside the `books` storage bucket
  page_count   int,
  cover_url    text,
  language     text default 'en',
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists books_owner_idx on books (owner_id);
create index if not exists books_visibility_idx on books (visibility);

-- ---------------------------------------------------------------- page cache
-- Extracted page text, kept so a resumable ingest never re-parses the PDF.
-- Dropped once the book reaches 'ready'.
create table if not exists book_pages (
  book_id uuid not null references books (id) on delete cascade,
  idx     int not null,                -- 0-based page index
  content text not null,
  primary key (book_id, idx)
);

-- ---------------------------------------------------------------- api keys
-- Users bring their own provider keys. The value is encrypted with a server
-- secret before it ever reaches this table, so the ciphertext is useless on its
-- own; `hint` is the last four characters, purely so a person can tell their
-- keys apart in the UI.
create table if not exists user_api_keys (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references profiles (id) on delete cascade,
  provider        text not null check (provider in ('gemini', 'openrouter')),
  label           text,
  secret          text not null,          -- AES-256-GCM envelope, see lib/crypto
  hint            text not null,          -- last 4 chars of the key
  disabled        boolean not null default false,
  -- Set when the provider refuses this key for quota; it is skipped until then.
  exhausted_until timestamptz,
  last_used_at    timestamptz,
  last_error      text,
  created_at      timestamptz not null default now()
);
create index if not exists user_api_keys_user_idx on user_api_keys (user_id, provider);

-- ---------------------------------------------------------------- parts
-- Thematic grouping above chapters ("Work and study"). Optional per book.
create table if not exists parts (
  id      uuid primary key default gen_random_uuid(),
  book_id uuid not null references books (id) on delete cascade,
  idx     int not null,
  title   text not null,
  unique (book_id, idx)
);

-- ---------------------------------------------------------------- chapters
create table if not exists chapters (
  id         uuid primary key default gen_random_uuid(),
  book_id    uuid not null references books (id) on delete cascade,
  part_id    uuid references parts (id) on delete set null,
  idx        int not null,              -- ordering within the book
  label      text,                      -- as printed, e.g. "1", "12b"
  title      text not null,
  summary    text,
  page_start int,
  page_end   int,
  unique (book_id, idx)
);
create index if not exists chapters_book_idx on chapters (book_id, idx);

-- ---------------------------------------------------------------- sections
-- A lettered block on the reference page: heading + prose + its glossary.
create table if not exists sections (
  id         uuid primary key default gen_random_uuid(),
  chapter_id uuid not null references chapters (id) on delete cascade,
  idx        int not null,
  label      text,                      -- "A", "B", "C"
  title      text,
  -- Markdown. Glossed terms carry an inline marker: the token {{v:3}} sits
  -- immediately after the term it annotates and links to vocab_items.marker.
  body       text not null default '',
  note       text,                      -- "Language help" / tip box
  unique (chapter_id, idx)
);

-- ---------------------------------------------------------------- vocabulary
create table if not exists vocab_items (
  id             uuid primary key default gen_random_uuid(),
  section_id     uuid not null references sections (id) on delete cascade,
  chapter_id     uuid not null references chapters (id) on delete cascade,
  idx            int not null,
  marker         text,                  -- "3" -> matches {{v:3}} in section body
  term           text not null,
  definition     text not null,
  part_of_speech text,
  example        text,
  unique (section_id, idx)
);
create index if not exists vocab_chapter_idx on vocab_items (chapter_id);

-- ---------------------------------------------------------------- exercises
create table if not exists exercises (
  id           uuid primary key default gen_random_uuid(),
  chapter_id   uuid not null references chapters (id) on delete cascade,
  idx          int not null,
  label        text,                    -- as printed, e.g. "2.1"
  kind         exercise_kind not null default 'other',
  instructions text not null,
  preamble     text,                    -- shared text or table above the questions
  unique (chapter_id, idx)
);

create table if not exists questions (
  id          uuid primary key default gen_random_uuid(),
  exercise_id uuid not null references exercises (id) on delete cascade,
  idx         int not null,
  label       text,                     -- "1", "2", ...
  prompt      text not null,
  -- Every answer the book (or an obvious equivalent) accepts. Grading treats
  -- element 0 as canonical and the rest as accepted variants.
  answer_key  text[] not null default '{}',
  explanation text,
  choices     text[],                   -- multiple_choice only
  unique (exercise_id, idx)
);
create index if not exists questions_exercise_idx on questions (exercise_id, idx);

-- ---------------------------------------------------------------- attempts
create table if not exists attempts (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references profiles (id) on delete cascade,
  question_id uuid not null references questions (id) on delete cascade,
  chapter_id  uuid not null references chapters (id) on delete cascade,
  answer      text not null,
  verdict     verdict not null,
  score       numeric(3,2) not null default 0,    -- 0.00 - 1.00
  feedback    text,                               -- LLM explanation
  corrected   text,                               -- model answer shown back
  graded_by   text,                               -- 'key' | 'gemini:...' | 'openrouter:...'
  created_at  timestamptz not null default now()
);
create index if not exists attempts_user_question_idx on attempts (user_id, question_id);
create index if not exists attempts_user_chapter_idx on attempts (user_id, chapter_id);

create table if not exists chapter_progress (
  user_id         uuid not null references profiles (id) on delete cascade,
  chapter_id      uuid not null references chapters (id) on delete cascade,
  read_at         timestamptz,
  exercises_done  int not null default 0,
  exercises_total int not null default 0,
  updated_at      timestamptz not null default now(),
  primary key (user_id, chapter_id)
);

-- ---------------------------------------------------------------- ingest jobs
-- Ingestion is resumable: each API invocation processes a slice of pages and
-- advances `cursor`, so a 300-page book never needs one long-running request.
create table if not exists ingest_jobs (
  id            uuid primary key default gen_random_uuid(),
  book_id       uuid not null references books (id) on delete cascade,
  status        ingest_status not null default 'uploaded',
  cursor        int not null default 0,   -- next page index to process
  total         int not null default 0,
  chapters_done int not null default 0,
  outline       jsonb,                    -- the chapter map, from pass one
  provider      text,
  model         text,                     -- overrides the configured ingest model
  error         text,
  log           jsonb not null default '[]'::jsonb,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists ingest_jobs_book_idx on ingest_jobs (book_id);

-- For databases created before the column existed.
alter table ingest_jobs add column if not exists model text;

-- ============================================================================
-- Row level security
-- ============================================================================
alter table profiles         enable row level security;
alter table books            enable row level security;
alter table book_pages       enable row level security;
alter table parts            enable row level security;
alter table chapters         enable row level security;
alter table sections         enable row level security;
alter table vocab_items      enable row level security;
alter table exercises        enable row level security;
alter table questions        enable row level security;
alter table attempts         enable row level security;
alter table chapter_progress enable row level security;
alter table ingest_jobs      enable row level security;
alter table user_api_keys    enable row level security;

-- A book is visible when it is public, or the caller owns it.
create or replace function can_read_book(b uuid)
returns boolean language sql stable security definer set search_path = public as $fn$
  select exists (
    select 1 from books
    where id = b
      and (visibility = 'public' or owner_id = auth.uid())
  );
$fn$;

create or replace function owns_book(b uuid)
returns boolean language sql stable security definer set search_path = public as $fn$
  select exists (select 1 from books where id = b and owner_id = auth.uid());
$fn$;

drop policy if exists profiles_self on profiles;
create policy profiles_self on profiles
  for all using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists books_read on books;
create policy books_read on books
  for select using (visibility = 'public' or owner_id = auth.uid());

drop policy if exists books_write on books;
create policy books_write on books
  for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- Raw page text is working data for the ingest, not reader content: only the
-- book's owner (and the service role, which bypasses RLS) ever touches it.
drop policy if exists book_pages_own on book_pages;
create policy book_pages_own on book_pages for all
  using (owns_book(book_id)) with check (owns_book(book_id));

-- Content tables: readable through the book, writable only by its owner.
drop policy if exists parts_read on parts;
create policy parts_read on parts for select using (can_read_book(book_id));
drop policy if exists parts_write on parts;
create policy parts_write on parts for all
  using (owns_book(book_id)) with check (owns_book(book_id));

drop policy if exists chapters_read on chapters;
create policy chapters_read on chapters for select using (can_read_book(book_id));
drop policy if exists chapters_write on chapters;
create policy chapters_write on chapters for all
  using (owns_book(book_id)) with check (owns_book(book_id));

drop policy if exists sections_read on sections;
create policy sections_read on sections for select
  using (exists (select 1 from chapters c where c.id = chapter_id and can_read_book(c.book_id)));
drop policy if exists sections_write on sections;
create policy sections_write on sections for all
  using (exists (select 1 from chapters c where c.id = chapter_id and owns_book(c.book_id)))
  with check (exists (select 1 from chapters c where c.id = chapter_id and owns_book(c.book_id)));

drop policy if exists vocab_read on vocab_items;
create policy vocab_read on vocab_items for select
  using (exists (select 1 from chapters c where c.id = chapter_id and can_read_book(c.book_id)));
drop policy if exists vocab_write on vocab_items;
create policy vocab_write on vocab_items for all
  using (exists (select 1 from chapters c where c.id = chapter_id and owns_book(c.book_id)))
  with check (exists (select 1 from chapters c where c.id = chapter_id and owns_book(c.book_id)));

drop policy if exists exercises_read on exercises;
create policy exercises_read on exercises for select
  using (exists (select 1 from chapters c where c.id = chapter_id and can_read_book(c.book_id)));
drop policy if exists exercises_write on exercises;
create policy exercises_write on exercises for all
  using (exists (select 1 from chapters c where c.id = chapter_id and owns_book(c.book_id)))
  with check (exists (select 1 from chapters c where c.id = chapter_id and owns_book(c.book_id)));

-- Questions carry the answer key; same read rule as the exercise they belong to.
drop policy if exists questions_read on questions;
create policy questions_read on questions for select
  using (exists (
    select 1 from exercises e join chapters c on c.id = e.chapter_id
    where e.id = exercise_id and can_read_book(c.book_id)));
drop policy if exists questions_write on questions;
create policy questions_write on questions for all
  using (exists (
    select 1 from exercises e join chapters c on c.id = e.chapter_id
    where e.id = exercise_id and owns_book(c.book_id)))
  with check (exists (
    select 1 from exercises e join chapters c on c.id = e.chapter_id
    where e.id = exercise_id and owns_book(c.book_id)));

drop policy if exists attempts_own on attempts;
create policy attempts_own on attempts
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists progress_own on chapter_progress;
create policy progress_own on chapter_progress
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Deliberately no policy for the anon/authenticated roles: nothing in the
-- browser ever reads or writes this table. Every operation goes through a
-- server route running as the service role, which checks ownership itself.
-- With RLS on and no policy, direct access from a client key returns nothing.

drop policy if exists jobs_own on ingest_jobs;
create policy jobs_own on ingest_jobs
  for all using (owns_book(book_id)) with check (owns_book(book_id));

-- ============================================================================
-- Storage bucket for uploaded PDFs (private; reached through signed URLs only).
-- Objects live at <user-id>/<book-id>.pdf
-- ============================================================================
insert into storage.buckets (id, name, public)
values ('books', 'books', false)
on conflict (id) do nothing;

drop policy if exists books_upload on storage.objects;
create policy books_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'books' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists books_readown on storage.objects;
create policy books_readown on storage.objects for select to authenticated
  using (bucket_id = 'books' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists books_delown on storage.objects;
create policy books_delown on storage.objects for delete to authenticated
  using (bucket_id = 'books' and (storage.foldername(name))[1] = auth.uid()::text);
