import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import * as config from '../src/config';
import { writeFileSync, mkdirSync, existsSync, rmSync } from 'fs';
import path from 'path';
import { LecturesModule } from '../src/modules/lectures/lectures.module';
import { LecturesController } from '../src/modules/lectures/lectures.controller';
import { TranscribeProcessor } from '../src/modules/lectures/transcribe.processor';
import { DownloadService } from '../src/modules/download/download.service';
import { SummarizeService } from '../src/modules/summarize/summarize.service';
import { ClassesModule } from '../src/modules/classes/classes.module';
import { StorageService } from '../src/modules/storage/storage.service';
import { truncateAll, cleanClassesDir } from './helpers/db';
import { authCookie } from './helpers/auth';
import { tryAcquireJobSlot, releaseJobSlot } from '../src/job-guard';
import { DEFAULT_SUMMARY_PROMPT } from '../src/modules/summarize/backends/prompt';

const mockDownload = {
  extractVideoUrl: jest.fn().mockResolvedValue('https://example.com/video.mp4'),
  downloadAndTranscribe: jest.fn().mockResolvedValue('Mock transcript content'),
};

const mockSummarize = {
  getSummarizer: jest.fn().mockResolvedValue({
    mergeSummaries: jest.fn().mockResolvedValue('Mock summary content'),
  }),
  withAbort: jest.fn().mockImplementation((p: Promise<any>) => p),
};

const mockProcessor = {
  run: jest.fn().mockResolvedValue(undefined),
};

// A started transcription leaves the SSE response open indefinitely in this
// mocked setup (the mocked processor never emits 'done'/'end', and
// superagent's 'response' event only fires once the body fully ends — never,
// here). So the start path is exercised by calling the controller method
// directly with fake req/res instead of going over HTTP.
function fakeRes() {
  return {
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
    write: jest.fn(),
    end: jest.fn(),
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  } as any;
}
function fakeReq() {
  return { on: jest.fn() } as any;
}

function parseSSE(raw: string): any[] {
  return raw
    .split('\n\n')
    .filter(chunk => chunk.startsWith('data: '))
    .map(chunk => JSON.parse(chunk.slice(6)));
}

const USER_A = 'user-a';
const USER_B = 'user-b';

describe('LecturesController', () => {
  let app: INestApplication;
  let storage: StorageService;
  let controller: LecturesController;
  let classId: string;

  const get = (path: string, user: string | null = USER_A) => {
    const req = request(app.getHttpServer()).get(path);
    return user ? req.set('Cookie', authCookie(user)) : req;
  };
  const post = (path: string, user: string | null = USER_A) => {
    const req = request(app.getHttpServer()).post(path);
    return user ? req.set('Cookie', authCookie(user)) : req;
  };
  const patch = (path: string, user: string | null = USER_A) => {
    const req = request(app.getHttpServer()).patch(path);
    return user ? req.set('Cookie', authCookie(user)) : req;
  };
  const del = (path: string, user: string | null = USER_A) => {
    const req = request(app.getHttpServer()).delete(path);
    return user ? req.set('Cookie', authCookie(user)) : req;
  };

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [ClassesModule, LecturesModule],
    })
      .overrideProvider(DownloadService).useValue(mockDownload)
      .overrideProvider(SummarizeService).useValue(mockSummarize)
      // The processor's own logic is unit-tested in transcribe-processor.spec.ts.
      .overrideProvider(TranscribeProcessor).useValue(mockProcessor)
      .compile();

    app = module.createNestApplication();
    await app.init();
    storage = module.get<StorageService>(StorageService);
    controller = module.get<LecturesController>(LecturesController);
  });

  afterAll(async () => {
    await app.close();
    cleanClassesDir();
  });

  beforeEach(async () => {
    truncateAll();
    jest.clearAllMocks();
    mockSummarize.getSummarizer.mockResolvedValue({
      mergeSummaries: jest.fn().mockResolvedValue('Mock summary content'),
    });
    mockSummarize.withAbort.mockImplementation((p: Promise<any>) => p);
    const cls = await post('/api/classes')
      .send({ name: 'Test Class' });
    classId = cls.body.id;
  });

  describe('auth', () => {
    it('returns 401 when not logged in', async () => {
      const res = await get(`/api/classes/${classId}/lectures`, null);
      expect(res.status).toBe(401);
    });

    it('returns 404 when another user owns the class', async () => {
      const res = await get(`/api/classes/${classId}/lectures`, USER_B);
      expect(res.status).toBe(404);
    });
  });

  // ── Lectures CRUD ──────────────────────────────────────────────────────────

  describe('GET /api/classes/:classId/lectures', () => {
    it('returns 404 for unknown class', async () => {
      const res = await get('/api/classes/bad-id/lectures');
      expect(res.status).toBe(404);
    });

    it('returns empty array for class with no lectures', async () => {
      const res = await get(`/api/classes/${classId}/lectures`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual([]);
    });
  });

  describe('POST /api/classes/:classId/lectures', () => {
    it('returns 400 when name is missing', async () => {
      const res = await post(`/api/classes/${classId}/lectures`)
        .send({ url: 'https://example.com/lecture' });
      expect(res.status).toBe(400);
    });

    it('returns 400 when url is missing', async () => {
      const res = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'Lecture 1' });
      expect(res.status).toBe(400);
    });

    it('returns 404 for unknown class', async () => {
      const res = await post('/api/classes/bad-id/lectures')
        .send({ name: 'L', url: 'https://example.com' });
      expect(res.status).toBe(404);
    });

    it('creates lecture with default pending status', async () => {
      const res = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'Lecture 1', url: 'https://example.com/1' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ name: 'Lecture 1', status: 'pending' });
      expect(res.body.id).toBeDefined();
    });

    it('ignores client-supplied status and always defaults to pending', async () => {
      const res = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L3', url: 'https://example.com/3', status: 'summarized' });
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('pending');
    });
  });

  describe('PATCH /api/classes/:classId/lectures/:lectureId', () => {
    it('updates lecture name and lectureDate', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'Original', url: 'https://example.com' });

      const res = await patch(`/api/classes/${classId}/lectures/${created.body.id}`)
        .send({ name: 'Updated', lectureDate: '2025-01-15' });
      expect(res.status).toBe(200);
      expect(res.body.name).toBe('Updated');
      expect(res.body.lectureDate).toBe('2025-01-15');
    });
  });

  describe('DELETE /api/classes/:classId/lectures/:lectureId', () => {
    const createLecture = async () =>
      (await post(`/api/classes/${classId}/lectures`).send({ name: 'To delete', url: 'https://example.com' })).body.id;

    it('deletes the DB row, its summaries and the lecture folder', async () => {
      const id = await createLecture();
      storage.saveSummaryVersion(classId, id, 'summary', 'gemini', undefined, 'P');
      const dir = storage.lectureDirPath(classId, id);
      expect(existsSync(dir)).toBe(true);

      const res = await del(`/api/classes/${classId}/lectures/${id}`);
      expect(res.status).toBe(200);
      expect(storage.getLecture(classId, id)).toBeFalsy();
      expect(existsSync(dir)).toBe(false);
      expect((await get(`/api/classes/${classId}/lectures`)).body).toHaveLength(0);
    });

    it('returns 404 for unknown lecture', async () => {
      const res = await del(`/api/classes/${classId}/lectures/nope`);
      expect(res.status).toBe(404);
    });

    it('returns 404 when another user owns the class', async () => {
      const id = await createLecture();
      const res = await del(`/api/classes/${classId}/lectures/${id}`, USER_B);
      expect(res.status).toBe(404);
      expect(storage.getLecture(classId, id)).toBeTruthy();
    });

    it.each(['transcribing', 'summarizing'])('returns 409 while status is %s', async (status) => {
      const id = await createLecture();
      storage.updateLectureMeta(classId, id, { status });
      const res = await del(`/api/classes/${classId}/lectures/${id}`);
      expect(res.status).toBe(409);
      expect(storage.getLecture(classId, id)).toBeTruthy();
    });

    it('returns 409 while a job is active for the lecture', async () => {
      const id = await createLecture();
      const key = `${classId}/${id}`;
      (controller as any).lecturesService.activeJobs.set(key, { controllers: new Map() });
      try {
        const res = await del(`/api/classes/${classId}/lectures/${id}`);
        expect(res.status).toBe(409);
      } finally {
        (controller as any).lecturesService.activeJobs.delete(key);
      }
    });
  });

  // ── Status transitions ─────────────────────────────────────────────────────

  describe('GET /api/classes/:classId/lectures/:lectureId/status', () => {
    it('returns full lecture object', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });

      const res = await get(`/api/classes/${classId}/lectures/${created.body.id}/status`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('pending');
    });

    it('returns 404 for unknown lecture', async () => {
      const res = await get(`/api/classes/${classId}/lectures/bad/status`);
      expect(res.status).toBe(404);
    });
  });

  // ── File endpoints ─────────────────────────────────────────────────────────

  describe('GET .../transcript', () => {
    it('returns 404 when no transcript exists', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });

      const res = await get(`/api/classes/${classId}/lectures/${created.body.id}/transcript`);
      expect(res.status).toBe(404);
    });

    it('returns transcript text when file exists', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });
      const id = created.body.id;

      const dir = storage.lectureDirPath(classId, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'transcript.txt'), 'Hello transcript');

      const res = await get(`/api/classes/${classId}/lectures/${id}/transcript`);
      expect(res.status).toBe(200);
      expect(res.text).toBe('Hello transcript');
    });
  });

  describe('GET .../summary', () => {
    it('returns 404 when no summary exists', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });

      const res = await get(`/api/classes/${classId}/lectures/${created.body.id}/summary`);
      expect(res.status).toBe(404);
    });
  });

  describe('GET .../summaries', () => {
    it('returns empty versions when no summaries', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });

      const res = await get(`/api/classes/${classId}/lectures/${created.body.id}/summaries`);
      expect(res.status).toBe(200);
      expect(res.body.versions).toEqual([]);
      expect(res.body.currentSummary).toBeNull();
    });
  });

  // ── Summarize SSE ──────────────────────────────────────────────────────────

  describe('POST .../summarize', () => {
    it('returns 400 when no transcript exists', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });

      const res = await post(`/api/classes/${classId}/lectures/${created.body.id}/summarize`);
      expect(res.status).toBe(400);
    });

    it('streams SSE events and saves summary when transcript exists', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });
      const id = created.body.id;

      const dir = storage.lectureDirPath(classId, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'transcript.txt'), 'Test transcript for summarization');

      const res = await post(`/api/classes/${classId}/lectures/${id}/summarize`)
        .buffer(true)
        .parse((response, callback) => {
          let data = '';
          response.on('data', (chunk: Buffer) => { data += chunk.toString(); });
          response.on('end', () => callback(null, data));
        });

      const events = parseSSE(typeof res.body === 'string' ? res.body : res.text);
      const done = events.find((e: any) => e.type === 'done');
      expect(done).toBeDefined();
      expect(done.status).toBe('summarized');
      expect(done.summary).toBe('Mock summary content');

      const statusRes = await get(`/api/classes/${classId}/lectures/${id}/status`);
      expect(statusRes.body.status).toBe('summarized');
    });

    it('reverts status to transcribed with lastError when summarization throws', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });
      const id = created.body.id;

      const dir = storage.lectureDirPath(classId, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'transcript.txt'), 'Test transcript');

      mockSummarize.getSummarizer.mockResolvedValueOnce({
        mergeSummaries: jest.fn().mockRejectedValue(new Error('Summarizer failed')),
      });

      await post(`/api/classes/${classId}/lectures/${id}/summarize`)
        .buffer(true)
        .parse((response, callback) => {
          let data = '';
          response.on('data', (chunk: Buffer) => { data += chunk.toString(); });
          response.on('end', () => callback(null, data));
        });

      const statusRes = await get(`/api/classes/${classId}/lectures/${id}/status`);
      expect(statusRes.body.status).toBe('transcribed');
      expect(statusRes.body.lastError).toBe('Summarizer failed');
    });

    it('passes the saved default model to the summarizer', async () => {
      const created = await post(`/api/classes/${classId}/lectures`).send({ name: 'L', url: 'https://example.com' });
      const id = created.body.id;
      const dir = storage.lectureDirPath(classId, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'transcript.txt'), 'Test transcript');
      storage.setSummarizeDefault({ backend: 'claude', model: 'claude-saved' });
      const merge = jest.fn().mockResolvedValue('S');
      mockSummarize.getSummarizer.mockResolvedValueOnce({ mergeSummaries: merge });

      await post(`/api/classes/${classId}/lectures/${id}/summarize`)
        .buffer(true)
        .parse((response, callback) => {
          let data = '';
          response.on('data', (chunk: Buffer) => { data += chunk.toString(); });
          response.on('end', () => callback(null, data));
        });

      expect(mockSummarize.getSummarizer).toHaveBeenCalledWith('claude');
      expect(merge.mock.calls[0][2]).toBe('claude-saved');
      const statusRes = await get(`/api/classes/${classId}/lectures/${id}/status`);
      expect(statusRes.body.summarizeModel).toBe('claude-saved');
    });

    describe('summary prompt', () => {
      async function summarizeWith(body: object = {}) {
        const created = await post(`/api/classes/${classId}/lectures`).send({ name: 'L', url: 'https://example.com' });
        const id = created.body.id;
        const dir = storage.lectureDirPath(classId, id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'transcript.txt'), 'Test transcript');
        const merge = jest.fn().mockResolvedValue('S');
        mockSummarize.getSummarizer.mockResolvedValueOnce({ mergeSummaries: merge });
        const res = await post(`/api/classes/${classId}/lectures/${id}/summarize`).send(body)
          .buffer(true)
          .parse((response, callback) => {
            let data = '';
            response.on('data', (chunk: Buffer) => { data += chunk.toString(); });
            response.on('end', () => callback(null, data));
          });
        return { id, res, merge };
      }

      it('uses the Default prompt and saves it with the version', async () => {
        const { id, merge } = await summarizeWith();
        expect(merge.mock.calls[0][3]).toBe(DEFAULT_SUMMARY_PROMPT);
        expect(storage.getSummaryVersions(classId, id).versions[0].prompt).toBe(DEFAULT_SUMMARY_PROMPT);
      });

      it('uses the Custom prompt from Settings', async () => {
        storage.setSummarizePrompt('Custom one');
        const { merge } = await summarizeWith();
        expect(merge.mock.calls[0][3]).toBe('Custom one');
      });

      it('a One-off prompt wins for that run only', async () => {
        storage.setSummarizePrompt('Custom one');
        const { id, merge } = await summarizeWith({ prompt: '  One-off  ' });
        expect(merge.mock.calls[0][3]).toBe('One-off');
        expect(storage.getSummaryVersions(classId, id).versions[0].prompt).toBe('One-off');
        expect(storage.getSummarizePrompt()).toBe('Custom one');
      });

      it('rejects an empty or too-long One-off prompt', async () => {
        expect((await summarizeWith({ prompt: '  ' })).res.status).toBe(400);
        expect((await summarizeWith({ prompt: 'x'.repeat(10_001) })).res.status).toBe(400);
      });

      it('lists null prompt for versions saved before prompts were recorded', async () => {
        const created = await post(`/api/classes/${classId}/lectures`).send({ name: 'L', url: 'https://example.com' });
        const summaryId = storage.saveSummaryVersion(classId, created.body.id, 'old', 'gemini', undefined, 'P');
        rmSync(path.join(storage.lectureDirPath(classId, created.body.id), 'summaries', `${summaryId}.prompt.txt`));
        expect(storage.getSummaryVersions(classId, created.body.id).versions[0].prompt).toBeNull();
      });
    });

    it('returns 400 instead of falling back when the picked provider has no key', async () => {
      const created = await post(`/api/classes/${classId}/lectures`).send({ name: 'L', url: 'https://example.com' });
      const id = created.body.id;
      const dir = storage.lectureDirPath(classId, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'transcript.txt'), 'Test transcript');

      const res = await post(`/api/classes/${classId}/lectures/${id}/summarize`).send({ backend: 'openai', model: 'gpt-x' });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('OPENAI_API_KEY');
      expect(mockSummarize.getSummarizer).not.toHaveBeenCalled();
    });

    it('returns 400 naming both keys when neither Gemini nor Anthropic key is in .env', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });
      const id = created.body.id;
      const dir = storage.lectureDirPath(classId, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'transcript.txt'), 'Test transcript');

      const gemini = jest.replaceProperty(config, 'GEMINI_API_KEY', undefined);
      const claude = jest.replaceProperty(config, 'ANTHROPIC_API_KEY', undefined);
      const res = await post(`/api/classes/${classId}/lectures/${id}/summarize`);
      gemini.restore();
      claude.restore();

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('GEMINI_API_KEY');
      expect(res.body.error).toContain('ANTHROPIC_API_KEY');
      expect(res.body.error).toContain('OPENAI_API_KEY');
      expect(mockSummarize.getSummarizer).not.toHaveBeenCalled();
    });
  });

  // ── Transcribe SSE ─────────────────────────────────────────────────────────

  describe('POST .../transcribe', () => {
    it('starts the job in-process with credentials from .env and marks status as transcribing', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });
      const id = created.body.id;

      await controller.transcribe(USER_A, classId, id, {}, fakeReq(), fakeRes());

      expect(mockProcessor.run).toHaveBeenCalledWith({
        classId, lectureId: id, userId: USER_A,
        opalCredentials: { username: 'test-user', password: 'test-pass', id: '123' },
        groqApiKey: 'dummy',
        maxDurationSecs: null,
      });
      const statusRes = await get(`/api/classes/${classId}/lectures/${id}/status`);
      expect(statusRes.body.status).toBe('transcribing');

      // Only the processor's finally block releases this in production —
      // bypassed here since the processor is mocked.
      releaseJobSlot(USER_A);
    });

    it('exposes the latest progress event on /status and /lectures while the job runs', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });
      const id = created.body.id;

      await controller.transcribe(USER_A, classId, id, {}, fakeReq(), fakeRes());
      const job = (controller as any).lecturesService.activeJobs.get(`${classId}/${id}`);
      job.bus.emit('event', { type: 'progress', step: 'transcribe', message: 'מוריד... 42%', pct: 42 });

      const statusRes = await get(`/api/classes/${classId}/lectures/${id}/status`);
      expect(statusRes.body.progress).toEqual({ message: 'מוריד... 42%', pct: 42 });
      const listRes = await get(`/api/classes/${classId}/lectures`);
      expect(listRes.body[0].progress).toEqual({ message: 'מוריד... 42%', pct: 42 });

      (controller as any).lecturesService.activeJobs.delete(`${classId}/${id}`);
      const after = await get(`/api/classes/${classId}/lectures/${id}/status`);
      expect(after.body.progress).toBeUndefined();

      releaseJobSlot(USER_A);
    });

    it('returns 400 naming GROQ_API_KEY when it is not in .env, without starting a job', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });

      const groq = jest.replaceProperty(config, 'GROQ_API_KEY', undefined);
      const res = await post(`/api/classes/${classId}/lectures/${created.body.id}/transcribe`);
      groq.restore();

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('GROQ_API_KEY');
      expect(mockProcessor.run).not.toHaveBeenCalled();
    });

    it('rejects transcribe with 429 while the same user already holds the job slot, but allows another user', async () => {
      const lecture = await post(`/api/classes/${classId}/lectures`).send({ name: 'L1', url: 'https://example.com/1' });

      expect(tryAcquireJobSlot(USER_A)).toBe(true); // simulate a job already in flight for this user

      const sameUserRes = await post(`/api/classes/${classId}/lectures/${lecture.body.id}/transcribe`, USER_A);
      expect(sameUserRes.status).toBe(429);

      const otherClass = await post('/api/classes', USER_B).send({ name: 'B Class' });
      const otherLecture = await post(`/api/classes/${otherClass.body.id}/lectures`, USER_B).send({ name: 'L', url: 'https://example.com/3' });
      const otherRes = fakeRes();
      await controller.transcribe(USER_B, otherClass.body.id, otherLecture.body.id, {}, fakeReq(), otherRes);
      expect(otherRes.status).not.toHaveBeenCalledWith(429);

      releaseJobSlot(USER_A);
      releaseJobSlot(USER_B);
    });
  });

  // ── Summary version CRUD ───────────────────────────────────────────────────

  describe('GET .../summaries/:summaryId', () => {
    it('returns 404 for unknown summary id', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });

      const res = await get(`/api/classes/${classId}/lectures/${created.body.id}/summaries/nonexistent`);
      expect(res.status).toBe(404);
    });

    it('returns summary text for a known summary id', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });
      const id = created.body.id;

      const summaryId = storage.saveSummaryVersion(classId, id, 'Version content', 'gemini', undefined, 'P');

      const res = await get(`/api/classes/${classId}/lectures/${id}/summaries/${summaryId}`);
      expect(res.status).toBe(200);
      expect(res.text).toBe('Version content');
    });
  });

  describe('DELETE .../summaries/:summaryId', () => {
    it('returns 404 for unknown summary id', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });

      const res = await del(`/api/classes/${classId}/lectures/${created.body.id}/summaries/nonexistent`);
      expect(res.status).toBe(404);
    });

    it('deletes a summary version', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });
      const id = created.body.id;

      const summaryId = storage.saveSummaryVersion(classId, id, 'to delete', 'gemini', undefined, 'P');
      const promptFile = path.join(storage.lectureDirPath(classId, id), 'summaries', `${summaryId}.prompt.txt`);
      expect(existsSync(promptFile)).toBe(true);

      const res = await del(`/api/classes/${classId}/lectures/${id}/summaries/${summaryId}`);
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(existsSync(promptFile)).toBe(false);

      const afterDelete = storage.getSummaryVersions(classId, id);
      expect(afterDelete.versions).toHaveLength(0);
    });
  });

  // ── Abort ──────────────────────────────────────────────────────────────────

  describe('POST .../abort', () => {
    it('returns 400 when type is invalid', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });

      const res = await post(`/api/classes/${classId}/lectures/${created.body.id}/abort`)
        .send({ type: 'invalid' });
      expect(res.status).toBe(400);
    });

    it('returns 404 when no active job', async () => {
      const created = await post(`/api/classes/${classId}/lectures`)
        .send({ name: 'L', url: 'https://example.com' });

      const res = await post(`/api/classes/${classId}/lectures/${created.body.id}/abort`)
        .send({ type: 'transcribe' });
      expect(res.status).toBe(404);
    });
  });
});
