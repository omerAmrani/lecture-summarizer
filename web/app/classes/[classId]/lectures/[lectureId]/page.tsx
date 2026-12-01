'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { marked } from 'marked';
import { apiFetch, deleteResource } from '@/lib/api';
import { streamSSE } from '@/lib/sse';
import { useConfigStatus, missingFor } from '@/lib/configStatus';
import { sendToStudySystem, studyResultText } from '@/lib/study';
import { useToast } from '@/app/components/Toast';
import { SummarizePicker, useSummarizeDefault } from '@/app/components/SummarizePicker';
import type { SummarizeChoice } from '@/app/components/SummarizePicker';
import { Status, fmtDateLong } from '@/app/components/Status';
import { Button } from '@/app/components/Button';
import { Select } from '@/app/components/Select';
import { fetchSummaryPrompt, saveSummaryPrompt } from '@/lib/summaryPrompt';

interface LectureMeta {
  id: string;
  name: string;
  lectureDate?: string | null;
  status: string;
  whisperBackend?: string | null;
  summarizeBackend?: string | null;
  summarizeModel?: string | null;
  summarizedAt?: string | null;
  currentSummary?: string | null;
  studySentAt?: string | null;
  lastStudyError?: string | null;
  progress?: { message?: string; pct?: number };
}

interface LectureListItem {
  id: string;
  name: string;
  lectureDate?: string | null;
  addedAt: string;
}

interface SummaryVersion {
  id: string;
  date: string;
  backend: string;
  model?: string | null;
  // null for versions made before prompts were saved.
  prompt?: string | null;
}

interface SummaryHistory {
  versions: SummaryVersion[];
  currentSummary: string | null;
}

type JobType = 'transcribe' | 'summarize';

const SUMMARIZE_IDLE = '🔄 סכם מחדש';
const RETRANSCRIBE_IDLE = '↻ תמלל מחדש';

export default function LecturePage() {
  const params = useParams<{ classId: string; lectureId: string }>();
  const router = useRouter();
  const classId = params.classId;
  const lectureId = params.lectureId;
  const { show: showToast, element: toastEl } = useToast();

  const [lecture, setLecture] = useState<LectureMeta | null>(null);
  const [lectures, setLectures] = useState<LectureListItem[]>([]);
  const [notFound, setNotFound] = useState(false);
  const [summary, setSummary] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [history, setHistory] = useState<SummaryHistory>({ versions: [], currentSummary: null });
  const [viewedSummaryId, setViewedSummaryId] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<'summary' | 'transcript'>('summary');
  const [transcript, setTranscript] = useState<string | null>(null);
  const configStatus = useConfigStatus();
  // Starts on the default from Settings; a change here applies to this run only.
  const savedChoice = useSummarizeDefault(configStatus);
  const [pickedChoice, setPickedChoice] = useState<SummarizeChoice | null>(null);
  const choice = pickedChoice ?? savedChoice;
  const transcribeHint = missingFor(configStatus, 'transcribe');
  const summarizeHint = missingFor(configStatus, 'summarize');
  // runSummarize transcribes first when there's no transcript yet.
  const summarizeNowHint = summarizeHint ?? (lecture?.status === 'pending' ? transcribeHint : null);
  const [jobActive, setJobActive] = useState(false);
  const [currentJobType, setCurrentJobType] = useState<JobType | null>(null);
  const [actionLabel, setActionLabel] = useState(SUMMARIZE_IDLE);
  const [retranscribeLabel, setRetranscribeLabel] = useState(RETRANSCRIBE_IDLE);
  const [progressPct, setProgressPct] = useState(0);
  const streamBufferRef = useRef('');
  // Active prompt (Custom or Default); a draft that differs from it is sent as a One-off prompt.
  const [activePrompt, setActivePrompt] = useState<string | null>(null);
  const [promptDraft, setPromptDraft] = useState<string | null>(null);

  const loadLecture = useCallback(async () => {
    try {
      const data: LectureMeta & { error?: string } = await apiFetch(
        `/api/classes/${classId}/lectures/${lectureId}/status`,
      ).then((r) => r.json());
      if (!data || data.error) {
        setNotFound(true);
        return;
      }
      setLecture(data);
      document.title = `${data.name} — האוניברסיטה הפתוחה`;
    } catch {
      setNotFound(true);
    }
  }, [classId, lectureId]);

  const loadLectures = useCallback(async () => {
    try {
      const data: LectureListItem[] = await apiFetch(`/api/classes/${classId}/lectures`).then((r) => r.json());
      if (Array.isArray(data)) setLectures(data);
    } catch {
      /* ignore */
    }
  }, [classId]);

  const loadSummary = useCallback(async () => {
    try {
      const r = await apiFetch(`/api/classes/${classId}/lectures/${lectureId}/summary`);
      if (!r.ok) return;
      setSummary(await r.text());
    } catch {
      /* ignore */
    }
  }, [classId, lectureId]);

  const loadHistory = useCallback(async () => {
    try {
      const data: SummaryHistory = await apiFetch(
        `/api/classes/${classId}/lectures/${lectureId}/summaries`,
      ).then((r) => r.json());
      setHistory(data);
    } catch {
      /* ignore */
    }
  }, [classId, lectureId]);

  useEffect(() => {
    loadLecture();
    loadLectures();
    fetchSummaryPrompt().then((p) => setActivePrompt(p.prompt)).catch(() => {});
  }, [loadLecture, loadLectures]);

  // Keep the header's % fresh while a transcription runs, whichever tab started it.
  const transcribing = lecture?.status === 'transcribing';
  useEffect(() => {
    if (!transcribing) return;
    const t = setInterval(loadLecture, 5000);
    return () => clearInterval(t);
  }, [transcribing, loadLecture]);

  useEffect(() => {
    if (!lecture) return;
    if (lecture.status === 'summarized') loadSummary();
    loadHistory();
  }, [lecture, loadSummary, loadHistory]);

  useEffect(() => {
    const onScroll = () => {
      const sc = document.documentElement.scrollTop || document.body.scrollTop;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      setProgressPct(max > 0 ? Math.min(100, (sc / max) * 100) : 0);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const summaryHtml = useMemo(
    () => (summary ? (marked.parse(summary) as string) : ''),
    [summary],
  );

  const readingMinutes = useMemo(() => {
    if (!summary) return 0;
    const words = summary.trim().split(/\s+/).length;
    return Math.max(1, Math.round(words / 200));
  }, [summary]);

  const { prevLecture, nextLecture } = useMemo(() => {
    const idx = lectures.findIndex((l) => l.id === lectureId);
    if (idx === -1) return { prevLecture: null, nextLecture: null };
    return {
      prevLecture: idx > 0 ? lectures[idx - 1] : null,
      nextLecture: idx < lectures.length - 1 ? lectures[idx + 1] : null,
    };
  }, [lectures, lectureId]);

  const toggleTranscript = async () => {
    if (activeView === 'transcript') {
      setActiveView('summary');
      return;
    }
    setActiveView('transcript');
    if (transcript === null) {
      try {
        const r = await apiFetch(`/api/classes/${classId}/lectures/${lectureId}/transcript`);
        setTranscript(r.ok ? await r.text() : 'אין תמלול זמין');
      } catch {
        setTranscript('אין תמלול זמין');
      }
    }
  };

  const stopJob = async () => {
    if (!currentJobType) return;
    try {
      await apiFetch(`/api/classes/${classId}/lectures/${lectureId}/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: currentJobType }),
      });
    } catch {
      /* ignore */
    }
  };

  const viewedVersion = history.versions.find((v) => v.id === (viewedSummaryId ?? history.currentSummary));
  const editedPrompt = promptDraft?.trim();
  const oneOffPrompt = editedPrompt && editedPrompt !== activePrompt ? editedPrompt : null;

  const togglePrompt = () => {
    setPromptDraft(promptDraft === null ? (viewedVersion?.prompt ?? activePrompt ?? '') : null);
  };

  const savePromptAsDefault = async () => {
    if (!editedPrompt) return;
    try {
      setActivePrompt((await saveSummaryPrompt(editedPrompt)).prompt);
      showToast('נשמר כברירת מחדל');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'שגיאה', true);
    }
  };

  const runSummarize = async () => {
    if (jobActive) return;
    setActionLabel('מתחיל...');
    setStreaming(false);
    streamBufferRef.current = '';
    try {
      const hasTranscript = await apiFetch(
        `/api/classes/${classId}/lectures/${lectureId}/transcript`,
      ).then((r) => r.ok);

      if (!hasTranscript) {
        setJobActive(true);
        setCurrentJobType('transcribe');
        setActionLabel('מתמלל...');
        await streamSSE(
          `/api/classes/${classId}/lectures/${lectureId}/transcribe`,
          {},
          (ev) => {
            if (ev.type === 'progress') setActionLabel(String(ev.message));
            else if (ev.type === 'aborted') throw new Error('aborted');
            else if (ev.type === 'error') throw new Error(String(ev.message));
          },
        );
      }

      setJobActive(true);
      setCurrentJobType('summarize');
      setActionLabel('מסכם...');
      setStreaming(true);

      await streamSSE(
        `/api/classes/${classId}/lectures/${lectureId}/summarize`,
        { ...(choice && { backend: choice.backend, model: choice.model }), ...(oneOffPrompt && { prompt: oneOffPrompt }) },
        (ev) => {
          if (ev.type === 'progress') {
            setActionLabel(String(ev.message));
          } else if (ev.type === 'token') {
            streamBufferRef.current += String(ev.token);
            setSummary(streamBufferRef.current);
          } else if (ev.type === 'done') {
            setSummary(String(ev.summary));
            setStreaming(false);
            showToast('הסיכום הושלם!');
          } else if (ev.type === 'aborted') {
            setStreaming(false);
            showToast('הפעולה בוטלה');
          } else if (ev.type === 'error') {
            throw new Error(String(ev.message));
          }
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'שגיאה';
      setStreaming(false);
      if (msg !== 'aborted') showToast(msg, true);
      else showToast('הפעולה בוטלה');
    } finally {
      setJobActive(false);
      setCurrentJobType(null);
      setActionLabel(SUMMARIZE_IDLE);
      setViewedSummaryId(null);
      setPromptDraft(null);
      loadLecture();
      loadHistory();
    }
  };

  const runRetranscribe = async () => {
    if (jobActive) return;
    setJobActive(true);
    setCurrentJobType('transcribe');
    try {
      await streamSSE(
        `/api/classes/${classId}/lectures/${lectureId}/transcribe`,
        {},
        (ev) => {
          if (ev.type === 'progress') setRetranscribeLabel(String(ev.message));
          else if (ev.type === 'aborted') throw new Error('aborted');
          else if (ev.type === 'error') throw new Error(String(ev.message));
        },
      );
      showToast('התמלול הושלם!');
      try {
        const r = await apiFetch(`/api/classes/${classId}/lectures/${lectureId}/transcript`);
        if (r.ok) setTranscript(await r.text());
      } catch {
        /* ignore */
      }
      setActiveView('transcript');
      loadLecture();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'שגיאה';
      if (msg === 'aborted') showToast('הפעולה בוטלה');
      else showToast(msg, true);
      loadLecture();
    } finally {
      setJobActive(false);
      setCurrentJobType(null);
      setRetranscribeLabel(RETRANSCRIBE_IDLE);
    }
  };

  // Omer checked the summary on screen: send that version. study-system replaces this lecture when sent again.
  const [sendingStudy, setSendingStudy] = useState(false);
  const [studyResult, setStudyResult] = useState<string | null>(null);
  const sendStudy = async () => {
    setSendingStudy(true);
    setStudyResult(null);
    try {
      const r = await sendToStudySystem(classId, lectureId, viewedSummaryId ?? history.currentSummary);
      setStudyResult(studyResultText(r));
      showToast('נשלח למערכת הלימוד');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'שגיאה', true);
    } finally {
      setSendingStudy(false);
      loadLecture();
    }
  };

  const copyActive = async () => {
    if (activeView === 'transcript') {
      if (!transcript) return;
      await navigator.clipboard.writeText(transcript);
      showToast('הועתק');
      return;
    }
    if (!summary) return;
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([summaryHtml], { type: 'text/html' }),
        'text/plain': new Blob([summary], { type: 'text/plain' }),
      }),
    ]);
    showToast('הועתק');
  };

  const viewSummary = async (summaryId: string) => {
    setPromptDraft(null);
    if (summaryId === history.currentSummary) {
      setViewedSummaryId(null);
      await loadSummary();
      setActiveView('summary');
      return;
    }
    try {
      const r = await apiFetch(
        `/api/classes/${classId}/lectures/${lectureId}/summaries/${summaryId}`,
      );
      if (!r.ok) throw new Error();
      setSummary(await r.text());
      setViewedSummaryId(summaryId);
      setActiveView('summary');
    } catch {
      showToast('שגיאה בטעינת סיכום', true);
    }
  };

  const deleteSummaryVersion = async () => {
    const id = viewedSummaryId ?? history.currentSummary;
    if (!id) return;
    const ok = await deleteResource(
      `/api/classes/${classId}/lectures/${lectureId}/summaries/${id}`,
      'למחוק סיכום זה?',
    );
    if (ok === null) return;
    try {
      const next: SummaryHistory = await apiFetch(
        `/api/classes/${classId}/lectures/${lectureId}/summaries`,
      ).then((r) => r.json());
      setHistory(next);
      setViewedSummaryId(null);
      if (next.currentSummary) await loadSummary();
      else setSummary('');
      showToast('הסיכום נמחק');
    } catch {
      showToast('שגיאה במחיקה', true);
    }
  };

  // API refuses (409) while a job runs, so the button is disabled then too.
  const lectureBusy = jobActive || lecture?.status === 'transcribing' || lecture?.status === 'summarizing';

  const deleteLecture = async () => {
    const ok = await deleteResource(
      `/api/classes/${classId}/lectures/${lectureId}`,
      'למחוק את ההרצאה, התמלול וכל הסיכומים שלה? בבדיקת הרצאות חדשות היא תתווסף מחדש.',
    );
    if (ok === null) return;
    if (!ok) {
      showToast('שגיאה במחיקה', true);
      return;
    }
    showToast('ההרצאה נמחקה');
    router.push(`/classes/${classId}`);
  };

  if (notFound) {
    return (
      <div className="page fade-in">
        <div className="display-h">
          <h1 className="display-h__title">הרצאה לא נמצאה</h1>
        </div>
      </div>
    );
  }

  const headerDate = lecture?.lectureDate ? fmtDateLong(lecture.lectureDate) : '';

  return (
    <div className="page lec-page fade-in">
      <div className="lec-progress">
        <span style={{ width: progressPct + '%' }} />
      </div>

      <div className="lec-h">
        <div>
          <h1 className="lec-h__title">{lecture?.name || 'טוען...'}</h1>
          <div className="lec-h__meta">
            {headerDate && <span>{headerDate}</span>}
            {readingMinutes > 0 && (
              <>
                <span className="dot" />
                <span>~{readingMinutes} דקות קריאה</span>
              </>
            )}
            {lecture && (
              <>
                <span className="dot" />
                <Status s={lecture.status} pct={transcribing ? lecture.progress?.pct : undefined} />
              </>
            )}
          </div>
        </div>
        <div className="lec-h__actions">
          {nextLecture && (
            <Button
              onClick={() => router.push(`/classes/${classId}/lectures/${nextLecture.id}`)}
              title={nextLecture.name}
            >
              הבאה →
            </Button>
          )}
          {prevLecture && (
            <Button
              onClick={() => router.push(`/classes/${classId}/lectures/${prevLecture.id}`)}
              title={prevLecture.name}
            >
              ← הקודמת
            </Button>
          )}
        </div>
      </div>

      <div className="lec-grid lec-grid--split">
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <Select
                value={viewedSummaryId ?? history.currentSummary ?? ''}
                onChange={(v) => v && viewSummary(v)}
                options={history.versions.map((v, i) => {
                  const label = ({ claude: 'Claude', gemini: 'Gemini', openai: 'OpenAI' } as Record<string, string>)[v.backend] ?? 'Other';
                  const num = history.versions.length - i;
                  return { value: v.id, label: `${label} #${num}` };
                })}
              />
              <Button
                variant={activeView === 'transcript' ? 'primary' : 'ghost'}
                aria-pressed={activeView === 'transcript'}
                onClick={toggleTranscript}
              >
                תמלול
              </Button>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button
                icon
                onClick={copyActive}
                disabled={!(activeView === 'transcript' ? transcript : summary)}
                title="העתק"
              >
                📋
              </Button>
              {activeView === 'summary' && summary && (
                <Button variant="danger-ghost" icon onClick={deleteSummaryVersion} title="מחק">
                  🗑
                </Button>
              )}
            </div>
          </div>

          {activeView === 'summary' &&
            (summary ? (
              <>
                {streaming && (
                  <div className="summary-toolbar" style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                    <span className="streaming-badge">
                      <span className="dot" /> מסכם...
                    </span>
                  </div>
                )}
                <div
                  className="summary"
                  data-testid="summary-body"
                  dangerouslySetInnerHTML={{ __html: summaryHtml }}
                />
              </>
            ) : (
              <div className="summary" style={{ textAlign: 'center', padding: '40px 0' }}>
                <p style={{ color: 'var(--muted)', marginBottom: 16 }}>אין סיכום עדיין</p>
                <Button size="md" data-testid="summarize-btn" onClick={runSummarize} disabled={!!summarizeNowHint} title={summarizeNowHint ?? undefined}>
                  ▶ סכם עכשיו
                </Button>
              </div>
            ))}

          {activeView === 'transcript' && (
            <div
              style={{
                whiteSpace: 'pre-wrap',
                fontSize: '0.85rem',
                color: 'var(--muted)',
                maxHeight: 400,
                overflow: 'auto',
              }}
            >
              {transcript ?? 'טוען תמלול...'}
            </div>
          )}
        </div>

        <aside className="lec-aside">
          <div className="lec-aside__meta">
            <div className="lec-aside__title">פרטי הסיכום</div>
            <dl>
              <div className="lec-aside__row">
                <dt>סיכום</dt>
                <dd>{lecture?.summarizeModel || '—'}</dd>
              </div>
              <div className="lec-aside__row">
                <dt>עודכן</dt>
                <dd>{fmtDateLong(lecture?.summarizedAt)}</dd>
              </div>
            </dl>
          </div>

          <div className="lec-aside__meta">
            <div className="lec-aside__title">פעולות</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label
                style={{ fontSize: '0.78rem', color: 'var(--muted)' }}
              >
                מודל AI
              </label>
              {choice && <SummarizePicker value={choice} onChange={setPickedChoice} status={configStatus} />}
              <Button block onClick={runSummarize} disabled={jobActive || !!summarizeNowHint} title={summarizeNowHint ?? undefined}>
                {actionLabel !== SUMMARIZE_IDLE && <span className="spinner" />}
                {actionLabel}
              </Button>
              {summary && (
                <Button block variant="ghost" onClick={togglePrompt} aria-expanded={promptDraft !== null} data-testid="toggle-prompt">
                  {promptDraft === null ? '📝 הצג פרומפט' : 'הסתר פרומפט'}
                </Button>
              )}
              {promptDraft !== null && (
                <>
                  <textarea
                    className="prompt-input"
                    dir="auto"
                    aria-label="פרומפט לסיכום"
                    data-testid="prompt-input"
                    value={promptDraft}
                    onChange={(e) => setPromptDraft(e.target.value)}
                  />
                  <div style={{ fontSize: '0.72rem', color: 'var(--muted)' }}>
                    {oneOffPrompt ? 'ישמש בסיכום מחדש הבא בלבד' : 'זהה לפרומפט ברירת המחדל'} · התמלול מצורף אוטומטית
                  </div>
                  <Button block size="xs" onClick={savePromptAsDefault} disabled={!oneOffPrompt} data-testid="save-prompt-default">
                    שמור כברירת מחדל
                  </Button>
                </>
              )}
              {summary && (
                <Button block variant="ghost" onClick={sendStudy} disabled={sendingStudy} data-testid="send-study">
                  {sendingStudy && <span className="spinner" />}
                  {lecture?.studySentAt ? '📚 שלח שוב למערכת הלימוד' : '📚 שלח למערכת הלימוד'}
                </Button>
              )}
              {studyResult && <div style={{ fontSize: '0.72rem', color: 'var(--muted)' }} data-testid="study-result">{studyResult}</div>}
              {lecture?.lastStudyError && !studyResult && (
                <div style={{ fontSize: '0.72rem', color: 'var(--error)' }} data-testid="study-error">השליחה נכשלה: {lecture.lastStudyError}</div>
              )}
              <Button block onClick={runRetranscribe} disabled={jobActive || !!transcribeHint} title={transcribeHint ?? undefined}>
                {retranscribeLabel !== RETRANSCRIBE_IDLE && <span className="spinner" />}
                {retranscribeLabel}
              </Button>
              {jobActive && (
                <Button variant="danger" size="md" block onClick={stopJob}>
                  ⏹ עצור
                </Button>
              )}
              <Button
                block
                variant="danger-ghost"
                onClick={deleteLecture}
                disabled={!lecture || lectureBusy}
                title={lectureBusy ? 'לא ניתן למחוק בזמן עיבוד — עצור קודם' : undefined}
                data-testid="delete-lecture"
              >
                🗑 מחק הרצאה
              </Button>
            </div>
          </div>
        </aside>
      </div>

      {toastEl}
    </div>
  );
}
