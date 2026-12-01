# Lectures

## Web

- Page: `/classes/[classId]/lectures/[lectureId]`
- Components: `BackendSelect`, `Toast`, `Status`
- Fetches go through `apiFetch` (`lib/api.ts`); SSE calls (`streamSSE`, `lib/sse.ts`) send the same `auth_token` session cookie internally — see `api/docs/lectures.md`.

**Layout:**
- Split view: main column (tabbed content pane) + sidebar (metadata + actions)
- Reading progress bar sticky above the content (scroll-tracked)
- Header: lecture name, date, status pill, reading-time estimate (~200 wpm), prev/next lecture navigation buttons
- Sidebar: summary details card (summary model, last summarized date), actions card (re-transcribe, re-summarize, delete lecture) — a running action shows a spinner next to its live progress message
- Breadcrumb (in the global `Topbar`) shows course name and the actual lecture name, fetched independently of this page

**Lecture navigation:**
- Prev/Next buttons in the header action bar navigate between lectures in chronological order (`COALESCE(lectureDate, addedAt) ASC`)
- Buttons are conditionally rendered — hidden when already at the first or last lecture
- Lecture list fetched from `GET /api/classes/:classId/lectures` on page load

**Content pane (single `activeView` state: `'summary' | 'transcript'`):**
- One markdown/text pane. There's no promote/"set as current" mechanism — the backend always treats the newest surviving summary version as the one `GET .../summary` returns, and the page always defaults to that on load
- The `<select>` of all summary versions (backend label + generation-order number, e.g. "Claude #2") is a pure viewer: picking one just fetches that version's text (`GET .../summaries/:id`, read-only) into the pane via local `viewedSummaryId` state — it does not change which version is latest, and resets back to the latest on next page load
- "תמלול" toggles the pane to the raw `transcript.txt` (lazy-loaded on first switch) and back to the summary on a second click
- Toolbar row (same line as the picker), icon-only buttons right-to-left: 📋 copy copies whichever content is currently shown (summary or transcript); 🗑 delete removes whichever summary version is currently selected (summary view only) — if that was the latest, the next-newest remaining version becomes latest
- Re-summarize button with provider + model picker (`SummarizePicker`), preset to the default saved in Settings. A change here applies to this run only; re-transcribe re-runs full transcription (no test-mode variant)
- "📝 הצג פרומפט" (only when there's a summary) opens an editable textarea with the prompt the viewed version was made with — or the active prompt (Custom, else Default) for versions made before prompts were saved. Switching version or finishing a run closes it.
  - If the text differs from the active prompt, the next "🔄 סכם מחדש" sends it as a One-off `prompt` for that run only; otherwise the request is unchanged
  - "שמור כברירת מחדל" saves the text as the Custom prompt (`PUT /api/settings/summarize-prompt`), the same as saving in Settings
- "📚 שלח למערכת הלימוד" / "📚 שלח שוב למערכת הלימוד" (only when there's a summary) calls `POST .../study` with the version on screen (`summaryId`); under the button it shows "נשלח: X פסקאות, Y הערות, Z הצעות", or `lastStudyError` after a failed send. The label flips once `studySentAt` is set. Helpers in `lib/study.ts`. See `api/docs/study.md`.
- "🗑 מחק הרצאה" (last in the actions card) confirms, calls `DELETE /api/classes/:classId/lectures/:lectureId` (row, transcript, audio, all summaries), then returns to the class page. Disabled while the lecture is transcribing/summarizing or a job runs here, because the API answers 409 then. A deleted lecture still on OPAL is re-added as `pending` by the next "check for new lectures", which is how to start a lecture over from scratch.
- Buttons are disabled with a hint tooltip when the API's `.env` lacks the keys they need (`lib/configStatus.ts`): re-transcribe needs OPAL + Groq; summarize needs Gemini, Claude or OpenAI, plus OPAL + Groq when the lecture has no transcript yet (it transcribes first)

**Gotcha:** summary streaming uses a buffer ref (`streamBufferRef`) to accumulate tokens before rendering, avoiding excessive re-renders during fast token streams.
