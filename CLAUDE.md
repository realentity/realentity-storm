# Working on Storm

This repository is public. Everything committed here, in every commit, is visible to everyone.

## Commits and pull requests

- No AI attribution: no co-author trailer naming an AI and no "generated with" line, in commit messages or pull
  request descriptions. The README's "How this was built" discloses it once. `.claude/settings.json` turns the trailers off
  and `.githooks/commit-msg` refuses them.
- Two long-lived branches. `main` is what is published: people install Storm with `git clone` and upgrade with
  `git pull`, so it only gets what has passed the gate before a release. `dev` holds the finished milestones that
  haven't yet.
- One small branch per change, named by kind: `feat/…`, `fix/…`, `docs/…`, `chore/…`. It goes to GitHub with a pull
  request; CI runs on it, once: on its pull request, not again on the push of the merge. It is merged only up to date
  with its base (the base merged into it first, and CI green after that), so what CI tested is what the base gets. It
  is squash-merged: one commit per change, the pull request's title as its message, so the title says what changed.
- After the merge the branch is deleted, on GitHub and locally (`git branch -D`, since a squashed branch doesn't look
  merged; `git fetch --prune`).
- A milestone's work goes through an integration branch, `feat/m74-<name>`, from an up-to-date `dev`. Each of its
  changes is one commit on it, its message the task and what changed (`feat: M74-T3 …`), checked locally first (below)
  and pushed: no pull request inside a milestone, and no CI on the push. `dev` is merged into it now and then, so it
  doesn't drift. When the milestone is done, one pull request from it to `dev`: the full CI tests the milestone as a
  whole there, and it is merged with a merge commit, so each change keeps its own commit; then the integration branch
  is deleted too.
- `dev` goes to `main` once it has passed the gate before a release (a milestone that tests the whole of Storm), and
  after a fix: one pull request, merged with a merge commit (then the release, for a release). `main` stays linear but
  for those merge commits. That pull request runs only the quick checks and CodeQL: its code is `dev`'s, tested on its
  way in. CI runs in full on it if `main` has a commit `dev` hasn't (merge `main` into `dev` first).
- A fix or change outside a milestone goes into `dev` too, as above, then `dev` into `main`: nothing goes straight to
  `main`.
- The full CI (build, lint, typecheck, unit tests, the worker's and the api's integration tests, the browser tests in
  three parts, side by side) runs on a milestone's pull request into `dev`, a fix's into `dev`, any pull request into
  `main` that isn't `dev` with all of `main`, a run by hand and the weekly run; only the last two measure coverage.
- Before committing: `pnpm lint`, `pnpm typecheck`, `pnpm test`; for changes to the api or worker also
  `pnpm test:e2e` (Docker); for the web app `pnpm test:web` (at least the browser tests of the pages it changes).

## Secrets and private data

- Never commit `.env`, `.infisical.yaml`, keys, tokens, passwords, database dumps, screenshots or run files, and never
  paste a real value from `.env` into code, tests, docs or a commit message. Examples and tests use made-up values.
- Keep the maintainer's own setup out of the repository: no host names, private domains, IP addresses, file paths
  of a particular machine, email addresses or other personal data. Use `example.com`, `*.example`, `*.test` and
  neutral names instead. `.githooks/pre-commit` (gitleaks) and `.githooks/pre-push` (a private list of forbidden
  patterns) check this, and CI runs gitleaks over the whole history.
- Credentials live encrypted in the database (docs/design.md §7); the LLM only ever sees references like
  `{{cred:mail}}`. Keep it that way.

## Documentation

- A new or changed step type, trigger or event goes into `docs/capabilities.md` in the same change.
- How it works: `docs/design.md` (its `§` numbers are cited from the code). Running it: `docs/self-hosting.md`.
- Milestone ids in comments (`M12-T5`) come from the development plan; keep them as they are.

## Storm's resources

- One way in (docs/design.md §9): a resource is loaded by a `StormSignature` or a `StormLookup` and written by
  signature only, through its resolver in `packages/db/src/resources`. Never query a resource's table, or write raw SQL,
  anywhere else: `storm/one-way-in` fails lint. Don't add to `one-way-in.allowed.json`; take a file out when its queries
  move behind a resolver.
