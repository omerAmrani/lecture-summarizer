import { test, expect } from '@playwright/test';

const API = 'http://localhost:3001';
const CLASS_ID = 'e2e-class';
const LECTURE_ID = 'e2e-lecture';

// Host-agnostic globs: a reused dev server may call 127.0.0.1 instead of localhost.
const STATUS_URL = `**/api/classes/${CLASS_ID}/lectures/${LECTURE_ID}/status`;
const SUMMARIES_URL = `**/api/classes/${CLASS_ID}/lectures/${LECTURE_ID}/summaries`;
const TRANSCRIPT_URL = `**/api/classes/${CLASS_ID}/lectures/${LECTURE_ID}/transcript`;

test.describe('Lecture detail page', () => {
  test.beforeEach(async ({ page }) => {
    await page.route(STATUS_URL, (route) =>
      route.fulfill({
        json: { id: LECTURE_ID, name: 'E2E Test Lecture', status: 'pending' },
      }),
    );
    await page.route(SUMMARIES_URL, (route) =>
      route.fulfill({ json: { versions: [], currentSummary: null } }),
    );
    await page.route(TRANSCRIPT_URL, (route) => route.fulfill({ status: 404 }));
  });

  test('header status shows the % of a transcription started elsewhere', async ({ page }) => {
    await page.route(STATUS_URL, (route) =>
      route.fulfill({
        json: { id: LECTURE_ID, name: 'E2E Test Lecture', status: 'transcribing', progress: { message: 'x', pct: 42 } },
      }),
    );
    await page.goto(`/classes/${CLASS_ID}/lectures/${LECTURE_ID}`);
    await expect(page.locator('.lec-h').getByTestId('status-pct')).toHaveText(/42%/);
  });

  test('summarize and re-transcribe are disabled with a hint naming the missing keys', async ({ page }) => {
    await page.route('**/api/config/status', (route) =>
      route.fulfill({
        json: {
          localMode: true, opal: true, groq: false, gemini: false, claude: false, openai: false,
          envKeys: { opal: 'OPENU_X', groq: 'GROQ_X', gemini: 'GEMINI_X', claude: 'CLAUDE_X', openai: 'OPENAI_X' },
          missing: { transcribe: ['GROQ_X'], summarize: ['GEMINI_X', 'CLAUDE_X', 'OPENAI_X'] },
        },
      }),
    );
    await page.goto(`/classes/${CLASS_ID}/lectures/${LECTURE_ID}`);
    const summarize = page.getByTestId('summarize-btn');
    await expect(summarize).toBeDisabled();
    await expect(summarize).toHaveAttribute('title', 'חסר ב-.env: GEMINI_X / CLAUDE_X / OPENAI_X');
  });

  test('shows lecture name and no-summary state for a pending lecture', async ({ page }) => {
    await page.goto(`/classes/${CLASS_ID}/lectures/${LECTURE_ID}`);
    await expect(page.locator('h1')).toContainText('E2E Test Lecture');
    await expect(page.getByText('אין סיכום עדיין')).toBeVisible();
    await expect(page.getByTestId('summarize-btn')).toBeVisible();
  });

  test('clicking summarize triggers SSE flow and renders the summary', async ({ page }) => {
    // Pin creds as configured: otherwise the buttons follow whatever .env the reused API has.
    await page.route('**/api/config/status', (route) =>
      route.fulfill({ json: { localMode: true, opal: true, groq: true, gemini: true, claude: true } }),
    );
    await page.route(`**/${LECTURE_ID}/transcribe`, (route) =>
      route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        body: 'data: {"type":"done","status":"transcribed"}\n\n',
      }),
    );
    await page.route(`**/${LECTURE_ID}/summarize`, (route) =>
      route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        body: 'data: {"type":"token","token":"Test "}\n\ndata: {"type":"token","token":"summary"}\n\ndata: {"type":"done","summary":"Test summary","status":"summarized"}\n\n',
      }),
    );

    await page.route('**/api/settings/summarize', (route) =>
      route.fulfill({ json: { default: { backend: 'gemini', model: 'gemini-saved' } } }),
    );
    await page.route('**/api/models/gemini', (route) =>
      route.fulfill({ json: { models: [{ id: 'gemini-saved', name: 'Gemini Saved', recommended: true }] } }),
    );

    await page.goto(`/classes/${CLASS_ID}/lectures/${LECTURE_ID}`);
    // The picker starts on the default saved in Settings.
    await expect(page.getByTestId('model-select')).toHaveText('Gemini Saved');
    const summarizeReq = page.waitForRequest((r) => r.url().endsWith('/summarize'));
    await page.getByTestId('summarize-btn').click();
    expect((await summarizeReq).postDataJSON()).toEqual({ backend: 'gemini', model: 'gemini-saved' });

    await expect(page.getByTestId('summary-body')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('הסיכום הושלם!')).toBeVisible();
  });

  test('re-summarize with an edited prompt sends it as a One-off prompt; save as default calls Settings', async ({ page }) => {
    await page.route('**/api/config/status', (route) =>
      route.fulfill({ json: { localMode: true, opal: true, groq: true, gemini: true, claude: true } }),
    );
    await page.route(STATUS_URL, (route) =>
      route.fulfill({ json: { id: LECTURE_ID, name: 'E2E Test Lecture', status: 'summarized', currentSummary: 'v1' } }),
    );
    await page.route(SUMMARIES_URL, (route) =>
      route.fulfill({ json: { versions: [{ id: 'v1', date: '2026-01-01', backend: 'gemini', prompt: 'Version prompt' }], currentSummary: 'v1' } }),
    );
    await page.route(`**/${LECTURE_ID}/summary`, (route) => route.fulfill({ body: 'Old summary' }));
    await page.route(TRANSCRIPT_URL, (route) => route.fulfill({ body: 'transcript' }));
    await page.route('**/api/settings/summarize-prompt', (route) =>
      route.fulfill({ json: { prompt: 'Active prompt', default: 'Active prompt', isCustom: false } }),
    );
    await page.route(`**/${LECTURE_ID}/summarize`, (route) =>
      route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        body: 'data: {"type":"done","summary":"New summary","status":"summarized"}\n\n',
      }),
    );

    await page.goto(`/classes/${CLASS_ID}/lectures/${LECTURE_ID}`);
    await page.getByTestId('toggle-prompt').click();
    // Opens with the prompt the viewed version was made with.
    const input = page.getByTestId('prompt-input');
    await expect(input).toHaveValue('Version prompt');
    await input.fill('Make it shorter');

    const save = page.waitForRequest((r) => r.url().endsWith('/summarize-prompt') && r.method() === 'PUT');
    await page.getByTestId('save-prompt-default').click();
    expect((await save).postDataJSON()).toEqual({ prompt: 'Make it shorter' });

    await input.fill('One-off tweak');
    const summarizeReq = page.waitForRequest((r) => r.url().endsWith('/summarize'));
    await page.getByRole('button', { name: '🔄 סכם מחדש' }).click();
    expect((await summarizeReq).postDataJSON()).toMatchObject({ prompt: 'One-off tweak' });
  });

  test('send to study system: sends the version on screen, shows the counts, then "send again"', async ({ page }) => {
    let sentAt: string | null = null;
    await page.route(STATUS_URL, (route) =>
      route.fulfill({ json: { id: LECTURE_ID, name: 'E2E Test Lecture', status: 'summarized', currentSummary: '1', studySentAt: sentAt } }),
    );
    await page.route(SUMMARIES_URL, (route) =>
      route.fulfill({ json: { versions: [{ id: '1', date: '2026-01-01T00:00:00Z', backend: 'gemini' }], currentSummary: '1' } }),
    );
    await page.route(`**/api/classes/${CLASS_ID}/lectures/${LECTURE_ID}/summary`, (route) => route.fulfill({ json: { summary: '# hi' } }));
    let body: any = null;
    await page.route(`**/api/classes/${CLASS_ID}/lectures/${LECTURE_ID}/study`, (route) => {
      body = route.request().postDataJSON();
      sentAt = new Date().toISOString();
      return route.fulfill({ json: { sentAt, passages: 4, duplicates: 0, notes: 1, suggestions: 2 } });
    });

    await page.goto(`/classes/${CLASS_ID}/lectures/${LECTURE_ID}`);
    const btn = page.getByTestId('send-study');
    await expect(btn).toHaveText(/שלח למערכת הלימוד/);
    await btn.click();
    await expect(page.getByTestId('study-result')).toHaveText('נשלח: 4 פסקאות, 1 הערות, 2 הצעות');
    await expect(btn).toHaveText(/שלח שוב/);
    expect(body).toEqual({ summaryId: '1' });
  });

  test('delete lecture: confirms, sends DELETE, returns to the class page', async ({ page }) => {
    let method: string | null = null;
    await page.route(`**/api/classes/${CLASS_ID}/lectures/${LECTURE_ID}`, (route) => {
      method = route.request().method();
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(`/classes/${CLASS_ID}/lectures/${LECTURE_ID}`);
    page.once('dialog', (d) => d.accept());
    await page.getByTestId('delete-lecture').click();
    await expect(page).toHaveURL(new RegExp(`/classes/${CLASS_ID}$`));
    expect(method).toBe('DELETE');
  });

  test('delete lecture is disabled while the lecture is transcribing', async ({ page }) => {
    await page.route(STATUS_URL, (route) =>
      route.fulfill({ json: { id: LECTURE_ID, name: 'E2E Test Lecture', status: 'transcribing' } }),
    );
    await page.goto(`/classes/${CLASS_ID}/lectures/${LECTURE_ID}`);
    await expect(page.getByTestId('delete-lecture')).toBeDisabled();
  });
});
