import { writeFileSync, rmSync, existsSync, mkdirSync } from 'fs';
import path from 'path';
import { DownloadService } from '../src/modules/download/download.service';
import { TMP_DIR } from '../src/config';

describe('DownloadService transcribe queue', () => {
  const jobId = 'test-job';
  const jobDir = path.join(TMP_DIR, jobId);
  const segPath = (i: number) => path.join(jobDir, `chunk_${String(i).padStart(3, '0')}.wav`);

  afterEach(() => {
    rmSync(jobDir, { recursive: true, force: true });
  });

  it('does not deadlock when an early segment fails while later segments are still queued', async () => {
    mkdirSync(jobDir, { recursive: true });
    for (let i = 0; i < 3; i++) writeFileSync(segPath(i), 'fake audio');

    const mockWhisper = {
      transcribe: jest.fn().mockImplementation((filePath: string) => {
        if (filePath.includes('chunk_000')) return Promise.reject(new Error('transcription failed'));
        return new Promise((resolve) => setTimeout(() => resolve({ text: 'ok', segments: [] }), 50));
      }),
    };
    const service = new DownloadService(mockWhisper as any);
    const queue = (service as any).runTranscribeQueue(jobId, undefined, () => {});

    // Enqueue 3 segments back-to-back so the 3rd is still in `pending` when
    // segment 0 fails (concurrency is 2 by default — see WHISPER_CONCURRENCY).
    queue.enqueue(0);
    queue.enqueue(1);
    queue.enqueue(2);

    await expect(queue.waitAll()).rejects.toThrow('transcription failed');
  });
});

describe('DownloadService ffmpeg invocation', () => {
  const service = new DownloadService({} as any);

  it('sends a browser User-Agent and OPAL referer before -i (CDN 403s ffmpeg default UA)', async () => {
    const spawnMock = jest.spyOn(require('child_process'), 'spawn');
    // Fail immediately so no real download happens.
    await expect(service.downloadAndTranscribe('ua-job', 'http://127.0.0.1:9/x.m3u8', 'k')).rejects.toThrow(/ffmpeg exited with code/);
    const args: string[] = spawnMock.mock.calls[0][1] as string[];
    const iIdx = args.indexOf('-i');
    expect(args.indexOf('-user_agent')).toBeGreaterThan(-1);
    expect(args.indexOf('-user_agent')).toBeLessThan(iIdx);
    expect(args[args.indexOf('-user_agent') + 1]).toMatch(/^Mozilla\/5\.0/);
    expect(args[args.indexOf('-referer') + 1]).toBe('https://opal.openu.ac.il/');
    spawnMock.mockRestore();
  });

  it('puts the last ffmpeg error line in the message, with URLs stripped', () => {
    const detail = (service as any).ffmpegErrorDetail([
      // Real ffmpeg 8.1 output for the CDN 403
      '[in#0 @ 0x1] Error opening input: Server returned 403 Forbidden (access denied)',
      'Error opening input file https://cdn.example/a.m3u8?hdnts=secret',
      'Error opening input files: Server returned 403 Forbidden (access denied)',
      'Exiting normally, received signal 2.',
    ]);
    expect(detail).toBe(': Error opening input files: Server returned 403 Forbidden (access denied)');
    expect(detail).not.toContain('secret');
  });

  it('adds nothing when ffmpeg printed nothing', () => {
    expect((service as any).ffmpegErrorDetail([])).toBe('');
  });
});
