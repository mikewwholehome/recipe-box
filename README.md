# Recipe Box

A small web app for saving recipes from any website, sharing them with
friends, and cooking hands-free with voice commands. Built for Chrome on
Android, laptops and tablets.

## What it does

- **Import from a link.** Paste a recipe URL (or use Chrome's Share menu once
  the app is installed) and it pulls only the ingredients and instructions
  from the schema.org Recipe data (JSON-LD) most recipe sites publish. The
  title, description, photo and video are deliberately ignored; you name the
  recipe yourself. Sites that refuse server requests can be saved with the
  "Save to Recipe Box" bookmark, which reads the same data in your browser.
- **Friends and groups.** Create a group, send the invite link, and friends
  sign in with their email. Everyone in a group sees the recipes shared with
  it. Only the person who added a recipe can edit or delete it; everyone else
  gets **Copy to my recipes**, which makes their own editable copy. The
  database enforces this (row-level security), not just the buttons.
- **Cooking mode.** Tap the mic once and say "scroll down", "scroll up",
  "a little down", "top", "bottom", "ingredients", "instructions",
  "next step", "go back", "step 4", "repeat" or "stop listening". The screen
  stays on, ingredients can be ticked off, and text size is adjustable.
- **Installable.** In Chrome on Android: menu > *Add to Home screen* /
  *Install app*.

## How it's built

| Piece | What | Cost |
| --- | --- | --- |
| `web/` | Plain HTML/CSS/JS, no build step | GitHub Pages, free |
| `supabase/migrations/001_init.sql` | Tables and access rules | Supabase free plan |
| `supabase/functions/import-recipe` | Fetches a page and reads the recipe | Supabase Edge Function, free tier |

Supabase's free plan pauses a project after 7 days with no activity; open the
Supabase dashboard and click *Restore* to wake it. The Pro plan ($25/month)
never pauses.

## Setup

1. **Supabase project.** Create a free project at supabase.com.
2. **Database.** Open *SQL Editor*, paste `supabase/migrations/001_init.sql`,
   and run it.
3. **Importer.** Deploy the function, either with the CLI
   (`supabase functions deploy import-recipe`) or in the dashboard under
   *Edge Functions > Deploy a new function > Via Editor*, named
   `import-recipe`, pasting `supabase/functions/import-recipe/index.ts`.
   Keep "Verify JWT" on.
4. **Optional: tidy steps with Claude.** Add an Edge Function secret named
   `ANTHROPIC_API_KEY` (*Edge Functions > Secrets*) holding a Claude API key
   from platform.claude.com. Imported steps are then rewritten into plain,
   concise directions by Claude Opus 5.5 (about 2 cents a recipe). Without
   the secret, or if the call fails, the page's own steps are kept.
5. **Website settings.** Put the project URL and anon/publishable key from
   *Project Settings > API* into `web/config.js`.
6. **Sign-in links.** In *Authentication > URL Configuration*, set *Site URL*
   to the website address (for example
   `https://YOUR-NAME.github.io/recipe-box/`) and add the same address under
   *Redirect URLs*.
7. **Optional: sign-in codes.** In *Authentication > Emails > Magic Link*, add
   `<p>Or enter this code: {{ .Token }}</p>` so people can type a code instead
   of tapping the link.
8. **Optional: Google sign-in.** Enable the Google provider under
   *Authentication > Sign In / Providers* (needs a Google Cloud OAuth client),
   then set `GOOGLE_SIGN_IN = true` in `web/config.js`.
9. **Publish.** Push to GitHub and set *Settings > Pages > Source* to
   *GitHub Actions*. The workflow in `.github/workflows/pages.yml` publishes
   `web/` on every push.

Supabase's built-in email sender only sends a few emails per hour. That is
fine for a handful of friends (sessions last until they sign out); for more,
add your own SMTP provider under *Authentication > Emails*.

## Tests

```sh
node --test tests/*.test.mjs
```

Covers the recipe parser, voice command matching, and private-network
blocking in the importer. The access rules were tested against PostgreSQL 16.
