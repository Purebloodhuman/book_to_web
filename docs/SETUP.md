# Supabase + Vercel setup

A runbook for standing up a Next.js app on Supabase (database, auth, file
storage) and deploying it to Vercel. Written to be reused: **Part 1–5** are the
generic steps for any project, and the boxes marked *This project* give the
concrete values for Bookshelf. When you reuse this elsewhere, swap those out.

Dashboard wording drifts over time. Where a menu has been renamed, the label in
brackets is what it used to be called — look for either.

---

## Before you start

| Thing | Why | Cost |
|---|---|---|
| GitHub account | Vercel deploys from a repo | Free |
| Supabase account | Postgres, auth, file storage | Free tier is enough to build on |
| Vercel account | Hosting | Free Hobby tier, with a 60s function limit |
| Node.js 20+ | Local dev | — |

Sign in to Supabase and Vercel **with GitHub**. It makes the repo connection in
Part 4 one click instead of a permissions detour.

> **This project** also needs one LLM key — Gemini
> (<https://aistudio.google.com/apikey>) or OpenRouter
> (<https://openrouter.ai/keys>). Neither is needed for the Supabase steps.

---

## Part 1 — Create the Supabase project

1. Go to <https://supabase.com/dashboard> → **New project**.
2. Fill in:
   - **Name** — anything; it is only a label.
   - **Database password** — generate one and **save it in a password manager
     now**. You need it for direct Postgres connections and the dashboard will
     not show it again. The app itself does not use it (it goes through the API
     keys instead), so a lost password is annoying, not fatal — it can be reset
     under *Settings → Database*.
   - **Region** — pick the one closest to your users, and note it. In Part 4 you
     will choose a Vercel region; matching them keeps every query on a short
     network hop instead of crossing an ocean twice per request.
3. Create it and wait ~2 minutes for provisioning.

---

## Part 2 — Collect the three values the app needs

Open **Project Settings** (gear icon) → **API Keys** *(formerly “API”)*.

You are after three values:

| Value | Where | Goes in |
|---|---|---|
| Project URL | Settings → **Data API** (or the API page) | `NEXT_PUBLIC_SUPABASE_URL` |
| Publishable / anon key | Settings → API Keys | `NEXT_PUBLIC_SUPABASE_ANON_KEY` |
| Secret / service_role key | Settings → API Keys, click **Reveal** | `SUPABASE_SERVICE_ROLE_KEY` |

### Which key is which — read this bit

Supabase changed its key format, and projects can show **two sets**:

- **New style**: `sb_publishable_…` and `sb_secret_…`
- **Legacy style**: `anon` and `service_role`, both long JWTs starting `eyJ…`

They map one to one — publishable ≡ anon, secret ≡ service_role — and either
set works. Take whichever your dashboard offers, preferring the new style on a
new project. The env var names in this codebase still say `ANON` and
`SERVICE_ROLE`; that is just a name, paste the new key into it.

**The two keys are not interchangeable.** The publishable/anon key is designed
to ship to browsers: it is restricted by Row Level Security, so it can only see
what your policies allow. The secret/service_role key **bypasses RLS entirely**.

> Never put the secret key in a variable prefixed `NEXT_PUBLIC_`. That prefix
> tells Next.js to inline the value into the JavaScript bundle sent to every
> visitor, which would hand each of them unrestricted read/write access to your
> whole database. If you ever do it by accident, rotate the key immediately
> (Settings → API Keys → **Rotate**) — removing it from the code is not enough,
> because the leaked value stays valid until rotated.

---

## Part 3 — Create the schema

Supabase gives you an empty Postgres database. Your tables, security policies
and storage buckets come from a SQL file you run once.

1. In the dashboard, open **SQL Editor** → **New query**.
2. Paste the entire contents of your schema file and click **Run**.
3. You want `Success. No rows returned`. Errors are almost always ordering
   problems — a table referencing another that does not exist yet — so re-run
   from the top after fixing.

> **This project**: paste [`db/schema.sql`](../db/schema.sql). It creates the
> tables, the RLS policies, and a private `books` storage bucket. It is written
> to be safely re-runnable (`create table if not exists`, `drop policy if
> exists`), so running it twice is harmless — useful when you change it later.

### Verify it worked

- **Table Editor** — your tables are listed.
- **Storage** — your bucket exists (`books`, for this project).
- **Authentication → Policies** — every table shows *RLS enabled*.

That last one deserves a moment. **A table with RLS disabled is fully readable
and writable by anyone holding your publishable key — which is everyone who
loads your site.** If a table shows "RLS not enabled", nothing else on that
table is protecting it. Enable it and add a policy before you put real data in.

---

## Part 4 — Configure authentication

Auth fails in exactly one predictable way: the redirect URL is not on the
allow-list, so the login link bounces the user somewhere useless. Set this up
before you test login, not after.

1. **Authentication → URL Configuration**.
2. **Site URL** — `http://localhost:3000` while developing. Change it to your
   real domain once deployed.
3. **Redirect URLs** — add every URL that is allowed to receive a login. Add
   all of these now, so you do not come back after each deploy:

   ```
   http://localhost:3000/**
   https://your-app.vercel.app/**
   https://your-custom-domain.com/**
   ```

   The `/**` wildcard covers every path under the origin. The exact path this
   app uses is `/auth/callback`.

4. **Email provider** — on by default, and enough for development. Supabase's
   built-in email sender is **rate limited to a handful of messages per hour**,
   which is fine for you testing and not fine for real users. Before launch,
   connect your own SMTP under *Authentication → Emails → SMTP Settings*
   (Resend, Postmark, SendGrid, AWS SES all work).

5. *Optional:* to add Google/GitHub sign-in, go to **Authentication →
   Providers**, enable one, and paste the client ID and secret from that
   provider's console. Its callback URL is shown on the same page — it must be
   registered on the provider's side too.

> **This project** uses magic links (email, no password). Nothing to configure
> beyond the redirect URLs above.

---

## Part 5 — Run it locally

```bash
cp .env.example .env.local
```

Fill in the three Supabase values from Part 2, plus whatever else your project
needs, then:

```bash
npm install
npm run dev
```

Open <http://localhost:3000> and sign in. The login email arrives within a
minute — check spam.

`.env.local` is gitignored and must stay that way. Committing it publishes your
secret key to anyone who can read the repo.

> **This project** also needs `GEMINI_API_KEY` **or** `OPENROUTER_API_KEY` in
> `.env.local`. Everything else in `.env.example` has a working default.

---

## Part 6 — Deploy to Vercel

### 6.1 Get the code on GitHub

```bash
git add -A
git commit -m "Initial commit"
gh repo create my-app --private --source=. --push
```

No `gh` CLI? Create an empty repo on github.com, then:

```bash
git remote add origin https://github.com/YOU/my-app.git
git push -u origin main
```

Before pushing, confirm no secrets are going with it:

```bash
git ls-files | grep -E '^\.env' 
```

That should print nothing, or only `.env.example`. If it lists `.env.local`,
stop and remove it from tracking (`git rm --cached .env.local`) before pushing —
and rotate any key that was already committed.

### 6.2 Import into Vercel

1. <https://vercel.com/new> → pick your repository.
2. Vercel detects Next.js and fills in the build settings. Leave them alone.
3. **Do not click Deploy yet** — add the environment variables first, or the
   first build fails and you wait through a second one.

### 6.3 Environment variables

Expand **Environment Variables** and add every line from your `.env.local`,
one at a time. Vercel also accepts a paste of the whole file into the key
field, which is much faster — it parses `KEY=value` lines.

Apply each to **Production, Preview and Development** unless you have a reason
to split them. If you want preview deploys to use a separate Supabase project
(a good habit once you have real data), scope the production values to
Production only and add the staging ones to Preview.

Now click **Deploy**. First build takes a couple of minutes.

### 6.4 Close the loop with Supabase

Deployment gives you a URL like `https://my-app.vercel.app`. Auth will not work
until Supabase trusts it:

1. **Authentication → URL Configuration**.
2. Set **Site URL** to the Vercel URL.
3. Confirm `https://my-app.vercel.app/**` is in **Redirect URLs**.

Then open the deployed site and sign in to confirm.

### 6.5 Region

**Vercel → Project Settings → Functions → Function Region.** Set it to the same
region you chose for Supabase in Part 1. Mismatched regions add 100–300 ms to
every database round trip, and a page doing several queries pays that each time.

### 6.6 Custom domain

**Project Settings → Domains** → add your domain, then create the DNS records
Vercel shows you at your registrar. HTTPS is issued automatically once DNS
resolves, usually minutes. Afterwards, update the Supabase **Site URL** and add
`https://your-domain.com/**` to redirect URLs.

---

## Part 7 — Know your limits

The free tiers are generous but they do bite, and they bite in ways that look
like bugs.

**Vercel Hobby**
- Functions are killed at **60 seconds**. A route declaring `maxDuration = 300`
  silently gets 60. Anything slower must be split into steps the client drives,
  or moved to a background worker.
- Request bodies cap at **4.5 MB**. Upload files from the browser straight to
  Supabase Storage rather than posting them through an API route.
- Commercial use requires a Pro plan.

**Supabase Free**
- Projects **pause after 7 days of no activity**. Restart is one click, but a
  paused project looks exactly like a broken one.
- 500 MB database, 1 GB file storage, 50k monthly active users.
- Built-in auth email is rate limited — see Part 4.

> **This project** splits its long PDF import into steps precisely because of
> the 60 s limit. On Hobby, set `INGEST_BATCH_SIZE=1` or `2`; on Pro, 3–5 is
> fine.

---

## Troubleshooting

**"Invalid API key"** — you pasted the URL into the key field, or grabbed the
key from a different project. Both are common. Re-copy from Settings → API Keys.

**Login email arrives, link goes to the wrong place or errors** — the redirect
URL is not allow-listed (Part 4.3), or **Site URL** still says localhost while
you are testing production.

**Queries return `[]` with no error** — this is what RLS looks like when it
blocks you. An empty result is a *successful* query that matched no rows the
caller is permitted to see. Check the table's policies, and confirm the request
is actually authenticated. Test a policy in the SQL editor with:

```sql
select auth.uid();   -- null means the request is anonymous
```

**Works locally, fails on Vercel** — an environment variable is missing from
the Vercel project, or was added *after* the last build. Env changes need a
redeploy to take effect: **Deployments → ⋯ → Redeploy**.

**Function times out at exactly 60 s or 10 s** — Hobby limit, or a route not
declaring `maxDuration`. See Part 7.

**Everything suddenly 500s after a week idle** — the Supabase project paused.
Resume it from the dashboard.

---

## Reuse checklist

For the next project, in order:

- [ ] Supabase project created; database password saved; region noted
- [ ] URL, publishable key, secret key collected
- [ ] Schema SQL run; every table shows **RLS enabled**
- [ ] Storage buckets created and their policies set
- [ ] Redirect URLs added for localhost, `*.vercel.app`, and the real domain
- [ ] `.env.local` filled in and **gitignored**
- [ ] Runs locally; login works
- [ ] Repo pushed with no `.env` files tracked
- [ ] Vercel imported; env vars added **before** first deploy
- [ ] Supabase Site URL updated to the deployed domain
- [ ] Vercel function region matched to the Supabase region
- [ ] Production SMTP configured before real users arrive
