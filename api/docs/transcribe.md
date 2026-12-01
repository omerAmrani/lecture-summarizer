# Transcription

Downloads a lecture video from OPAL and transcribes it to text using Whisper.

## API

- Modules: `DownloadModule`, `WhisperModule`
- Entry point: `LecturesController POST .../transcribe` (SSE) — see [lectures.md](lectures.md) for SSE details

**Flow:**
1. `DownloadService.extractVideoUrl()` — Playwright login to OPAL, extracts direct video URL
2. `DownloadService.downloadAndTranscribe()` — downloads video, converts to `audio.mp3` via ffmpeg, runs Whisper
3. Saves result to `transcript.txt` in the lecture data directory
4. Sets lecture status: `transcribing` → `transcribed`
5. Deletes `audio.mp3` after saving transcript

**Backend:** Groq Whisper API (`whisper-large-v3-turbo`, requires `GROQ_API_KEY`). Retries up to 5× on rate limits with exponential backoff.

**Gotcha:** transcript path must exist and be non-empty before summarization is allowed.

**Gotcha — CDN User-Agent:** the HLS stream is served by an Akamai CDN (`*.bynetcdn.com`) that answers **403** to ffmpeg's default `Lavf/…` User-Agent (since ~late Nov 2026). ffmpeg is spawned with a browser `-user_agent` and `-referer https://opal.openu.ac.il/`. Cookies are not needed: the signed `hdnts` token in the URL is enough.

**ffmpeg errors:** a non-zero exit's message includes ffmpeg's last error line, with URLs replaced by `<url>`, e.g. `ffmpeg exited with code 8: Error opening input: Server returned 403 Forbidden (access denied)`. Exit code 8 is ffmpeg's code for any HTTP 4xx/5xx from the stream server.

## Web

- Class detail page — "סכם" button runs transcribe + summarize in sequence via SSE
- Lecture detail page — "תמלל מחדש" re-runs full transcription
- See [lectures.md](../../web/docs/lectures.md)

## Logging

Each step logs `[transcribe] <stage> starting: <classId>/<lectureId>`, where stage is `login`, `download` or `save`. A failure logs `[transcribe] <stage> error|aborted`, so the server log shows which step broke.
