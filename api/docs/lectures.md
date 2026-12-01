# Lectures

Lecture lifecycle management: CRUD, status machine, transcription and summarization SSE endpoints.

## API

- Module: `LecturesModule`
- Controller: `LecturesController` (`api/classes/:classId/lectures`)

**Ownership:** every route requires a valid `auth_token` session cookie (401 if missing/invalid) and 404s if the logged-in user doesn't own the parent class — see `docs/classes.md`. Checked once per request (`requireOwnedClass`) before any lecture lookup.

**CRUD routes:**
- `GET /api/classes/:classId/lectures` — list lectures for a class
- `POST /api/classes/:classId/lectures` — create lecture (`name`, `url` required; `lectureDate` optional). Always starts at `pending`.
- `PATCH /api/classes/:classId/lectures/:lectureId` — update `name` / `lectureDate`
- `GET /api/classes/:classId/lectures/:lectureId/status` — full lecture record
- `DELETE /api/classes/:classId/lectures/:lectureId` — delete a lecture: its summaries + DB row (one transaction), then its folder (`transcript.txt`, `audio.mp3`, summaries, `meta.json`). 409 while the lecture is `transcribing`/`summarizing` or has an active job — abort first.

While a transcription is running, both `GET .../lectures` and `GET .../status` add `progress: { message, pct? }`, the latest `progress` SSE event. It's kept in memory on the active job only, never written to the DB or `meta.json`, and disappears when the job ends or the server restarts. Polling clients (another tab, or the same tab after a refresh) use it to show the % without attaching to the SSE stream.

A deleted lecture is not remembered: if it's still on OPAL, the next detect/sync re-adds it as a fresh `pending` lecture. That's the intended way to start a lecture over from scratch.

**Status machine:**
`pending` → `transcribing` → `transcribed` → `summarizing` → `summarized`

Only these 5 statuses exist. A failure or user-abort during `transcribing`/`summarizing` doesn't move to a separate error status — it reverts to the state the lecture was in before that step started (`transcribing` → `pending`, `summarizing` → `transcribed`) and attaches `lastError` + `lastErrorAt`. The lecture is then retried simply by re-triggering the same action (transcribe/summarize) — there's no dedicated retry endpoint; a successful run clears `lastError`/`lastErrorAt`.

There is no `skipped` status — every lecture created (manually or via sync/cron detection) starts at `pending` and flows through the pipeline.

**Transcribe (SSE):** `POST .../transcribe`
- login to OPAL → extract video URL → download + ffmpeg → whisper → save `transcript.txt`
- Needs `OPENU_USERNAME`/`OPENU_PASSWORD`/`OPENU_ID` + `GROQ_API_KEY` in the API's `.env` — `400` naming the missing keys otherwise (see `src/credentials.ts`, docs/adr/0002)
- Runs in-process (`TranscribeProcessor.run`, fire-and-forget from the controller) — no queue/Redis. A job in flight when the API stops is lost; `resetStuckProcessing()` reverts it to `pending` on the next boot (docs/adr/0001)
- Body: `{ test: true }` caps download at 30 min
- A second client connecting to an in-progress job attaches to the existing bus (no duplicate job)
- Per-user concurrency cap: a user can only have one active transcribe/detect/sync job at a time (across all classes/lectures) — a second one returns `429` (`src/job-guard.ts`). This is separate from the "attach to existing bus" case above, which is a reconnect to the *same* job, not a second one.

**Summarize (SSE):** `POST .../summarize`
- reads `transcript.txt` → summarizes via backend → saves versioned summary → sets as current
- Body: optional `{ backend: 'gemini' | 'claude' | 'openai', model?: string, prompt?: string }`. `prompt` is a One-off prompt for this run only (never saved as the Custom prompt); empty or over 10,000 chars is a `400`. A requested backend without a key is a `400` (no silent fallback). With none requested it uses the saved default, then `SUMMARIZE_BACKEND`, then any configured provider. See [summarize.md](summarize.md) for model resolution

**SSE event shapes:**
- `{ type: 'progress', step, message, pct? }` — `pct` (0–99) is set only on ffmpeg download progress during transcribe
- `{ type: 'token', token }` — streaming token during summarization
- `{ type: 'done' }`
- `{ type: 'error' | 'aborted', message }`

**Abort:** `POST .../abort` with `{ type: 'transcribe' | 'summarize' }`

**File routes:**
- `GET .../transcript` — raw `transcript.txt`
- `GET .../summary` — latest summary version's content (`lectures.currentSummary` always points at the newest surviving version — there's no manual "set current" anymore)
- `GET .../summaries` — list of all summary versions `{ versions[], currentSummary }`; each version has `{ id, date, backend, model, prompt }` (`prompt` is `null` for versions made before prompts were saved)
- `GET .../summaries/:summaryId` — specific version content (read-only, does not change which version is latest)
- `DELETE .../summaries/:summaryId` — delete a version (and its saved prompt); if it was the latest, the next-newest remaining version becomes latest

## Web

- Pages: class detail (`/classes/[classId]`), lecture detail (`/classes/[classId]/lectures/[lectureId]`)
- See [lectures.md](../../web/docs/lectures.md)
