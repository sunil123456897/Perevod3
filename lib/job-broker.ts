import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import {
  DiskDatabaseConflictError,
  getStudioSqliteDb,
  isProcessPidAlive,
  nextMonotonicIsoTimestamp,
  type StudioSqliteDatabase,
} from './sqlite-db-server.ts';
import {
  runPipelineBatchOnNovel,
  ServerPipelineExecutionAdapter,
} from './pipeline-run-engine.ts';
import {
  backupRusBeforeRewrite,
  resolveNovelFolderLayout,
  writeQuarantinedChapterToFolder,
  writeVerifiedChapterToFolders,
} from './folder-sync-server.ts';
import type {
  LlmProviderConfig,
  PipelineJobEvent,
  PipelineJobMode,
  PipelineJobRecord,
} from './pipeline-types.ts';
import type { ChapterRecord, NovelProject } from './seed-data.ts';

const MAX_EVENT_HISTORY_PER_JOB = 200;
const MAX_RECENT_COMPLETED_HISTORIES = 25;

export interface StartPipelineJobInput {
  novelId: string;
  targetChapterIds?: string[];
  startChapter?: number;
  endChapter?: number;
  mode?: PipelineJobMode;
  autoCanonEnabled?: boolean;
  twoPassCriticEnabled?: boolean;
  llmConfig: LlmProviderConfig;
}

export interface AgyAgentExecutionRequest {
  novel: NovelProject;
  targetChapterIds: string[];
  mode: PipelineJobMode;
  llmConfig: LlmProviderConfig;
  signal: AbortSignal;
  onLog: (phase: string, message: string) => void;
}

export type AgyAgentRunnerFn = (req: AgyAgentExecutionRequest) => Promise<void>;

export function buildAntigravityWorkflowCommand(params: {
  novelId: string;
  mode: PipelineJobMode;
  llmConfig: LlmProviderConfig;
  targetChapterIds?: string[];
  engDir?: string;
  rusDir?: string;
}): string {
  const windowSize = Math.max(1, Math.min(5, Math.round(params.llmConfig.workflowWindowSize || 3)));
  const execMode = params.llmConfig.agyExecutionMode || 'workflow_parallel';
  const payload: Record<string, unknown> = {
    novel: params.novelId,
    job_mode: params.mode,
    window_size: windowSize,
    execution_mode: execMode,
    scout_model: 'flash',
    draft_model: 'inherit',
    stylist_model: 'inherit',
    stage_models: {
      pass0_scout: params.llmConfig.scoutModelId || 'gemini-4-hydrogen-low',
      pass1_draft: params.llmConfig.modelId || 'gemini-4-hydrogen-high',
      pass2_critic: params.llmConfig.criticModelId || 'gemini-4-neon-high',
      pass3_stylist: params.llmConfig.stylistModelId || 'gemini-4-neon-high',
      self_repair: params.llmConfig.repairModelId || 'gemini-4-hydrogen-high',
    },
  };
  if (params.engDir) payload.eng_dir = params.engDir;
  if (params.rusDir) payload.rus_dir = params.rusDir;
  if (Array.isArray(params.targetChapterIds) && params.targetChapterIds.length > 0) {
    payload.chapter_ids = params.targetChapterIds;
  }
  return `/run-workflow Run scripts/workflows/translate_novel_workflow.py with args ${JSON.stringify(payload)}`;
}

export function buildAntigravityHeadlessPrompt(params: {
  novel: NovelProject;
  targetChapterIds: string[];
  mode: PipelineJobMode;
  llmConfig: LlmProviderConfig;
}): string {
  const useWorkflow =
    (params.llmConfig.agyExecutionMode || 'workflow_parallel') === 'workflow_parallel' &&
    params.targetChapterIds.length > 1;
  if (useWorkflow) {
    return buildAntigravityWorkflowCommand({
      novelId: params.novel.id,
      mode: params.mode,
      llmConfig: params.llmConfig,
      targetChapterIds: params.targetChapterIds,
      engDir: params.novel.folderBinding?.engDir,
      rusDir: params.novel.folderBinding?.rusDir,
    });
  }

  return [
    `Use the \`translate-folder-chapter\` skill (.agents/skills/translate-folder-chapter/SKILL.md) and the \`perevod3-studio\` MCP server to process chapters ${JSON.stringify(params.targetChapterIds)} of novel "${params.novel.id}" in mode "${params.mode}".`,
    `Configured stage models: Pass 0 Scout=${params.llmConfig.scoutModelId || 'gemini-4-hydrogen-low'}, Pass 1 Draft=${params.llmConfig.modelId || 'gemini-4-hydrogen-high'}, Pass 2 Critic=${params.llmConfig.criticModelId || 'gemini-4-neon-high'}, Pass 3 Blind Stylist=${params.llmConfig.stylistModelId || 'gemini-4-neon-high'}, Self-Repair=${params.llmConfig.repairModelId || 'gemini-4-hydrogen-high'}.`,
    `Process chapters sequentially in order. For Pass 3 (unless mode is "glossary_repair"), invoke the native "blind-stylist" subagent WITHOUT passing the English source text.`,
    `Commit every chapter via \`studio_commit_verified_chapter\` and summarize verified/quarantined counts.`,
  ].join('\n');
}

async function defaultAgyAgentRunner(req: AgyAgentExecutionRequest): Promise<void> {
  const prompt = buildAntigravityHeadlessPrompt({
    novel: req.novel,
    targetChapterIds: req.targetChapterIds,
    mode: req.mode,
    llmConfig: req.llmConfig,
  });

  const primaryModel = req.llmConfig.modelId || 'gemini-4-hydrogen-high';
  const cliArgs = [
    '--model',
    primaryModel,
    '--output-format',
    'stream-json',
    '-p',
    prompt,
  ];

  req.onLog(
    'Antigravity Agent',
    `Запуск немодифицированного agy -p (${req.llmConfig.agyExecutionMode || 'workflow_parallel'}, ${req.targetChapterIds.length} гл., модель ${primaryModel})`
  );

  await new Promise<void>((resolve, reject) => {
    const child = spawn('agy', cliArgs, {
      cwd: process.cwd(),
      shell: false,
      windowsHide: true,
    });

    let stderrBuf = '';
    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore kill failure
      }
    };
    if (req.signal.aborted) {
      onAbort();
      reject(new Error('Задача остановлена пользователем.'));
      return;
    }
    req.signal.addEventListener('abort', onAbort, { once: true });

    let lineRemainder = '';
    child.stdout.on('data', (chunk: Buffer | string) => {
      const text = lineRemainder + chunk.toString();
      const lines = text.split(/\r?\n/);
      lineRemainder = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(line) as {
            event?: string;
            step_update?: { step_type?: string; text_delta?: string };
            result?: { status?: string; error?: string };
          };
          if (parsed.event === 'result' && parsed.result?.status === 'ERROR') {
            req.onLog('Antigravity Agent', `Ошибка CLI: ${parsed.result.error || 'ERROR'}`);
          } else if (
            parsed.event === 'step_update' &&
            parsed.step_update?.text_delta &&
            parsed.step_update.text_delta.trim().length > 0
          ) {
            const snippet = parsed.step_update.text_delta.trim().slice(0, 140);
            if (snippet.length >= 12) {
              req.onLog('Antigravity Agent', snippet);
            }
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      stderrBuf += chunk.toString();
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      req.signal.removeEventListener('abort', onAbort);
      if (err.code === 'ENOENT') {
        reject(
          new Error(
            'Бинарный файл `agy` не найден в PATH. Установите Google Antigravity CLI и выполните вход в подписку, либо переключите провайдер в настройках ИИ на Google AI Studio API / Colab L4.'
          )
        );
        return;
      }
      reject(new Error(`Не удалось запустить agy CLI: ${err.message}`));
    });

    child.on('close', (code) => {
      req.signal.removeEventListener('abort', onAbort);
      if (req.signal.aborted) {
        reject(new Error('Задача остановлена пользователем.'));
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            `agy CLI завершился с кодом ${code}: ${stderrBuf.trim().slice(0, 400) || 'проверьте авторизацию и квоту подписки через agy /usage'}`
          )
        );
        return;
      }
      resolve();
    });
  });
}

interface ActiveJobRun {
  job: PipelineJobRecord;
  controller: AbortController;
  emitter: EventEmitter;
  history: PipelineJobEvent[];
}

export class StudioPipelineJobBroker {
  private readonly activeRuns = new Map<string, ActiveJobRun>();
  private readonly recentHistories = new Map<string, PipelineJobEvent[]>();
  private lastTimestamp: string | null = null;
  private readonly dbOverride?: StudioSqliteDatabase;
  private readonly agyRunnerOverride?: AgyAgentRunnerFn;

  constructor(
    dbOverride?: StudioSqliteDatabase,
    options?: { agyAgentRunner?: AgyAgentRunnerFn }
  ) {
    this.dbOverride = dbOverride;
    this.agyRunnerOverride = options?.agyAgentRunner;
  }

  private getDb(): StudioSqliteDatabase {
    return this.dbOverride ?? getStudioSqliteDb();
  }

  private nextIso(): string {
    this.lastTimestamp = nextMonotonicIsoTimestamp(this.lastTimestamp);
    return this.lastTimestamp;
  }

  private reconcileOrphanedJob(job: PipelineJobRecord): PipelineJobRecord {
    const isInFlightStatus = job.status === 'running' || job.status === 'queued';
    if (!isInFlightStatus || this.activeRuns.has(job.id)) {
      return job;
    }

    if (
      typeof job.ownerPid === 'number' &&
      job.ownerPid > 0 &&
      job.ownerPid !== process.pid &&
      isProcessPidAlive(job.ownerPid)
    ) {
      return job;
    }

    const updated: PipelineJobRecord = {
      ...job,
      status: 'failed',
      errorText:
        job.errorText ||
        'Сервер был перезапущен во время выполнения фоновой задачи. Запустите повторный прогон оставшихся глав.',
      updatedAt: this.nextIso(),
    };
    try {
      this.getDb().upsertPipelineJob(updated);
    } catch {
      // Ignore write failures during reconciliation
    }
    return updated;
  }

  public listJobs(novelId?: string): PipelineJobRecord[] {
    const rows = this.getDb().listPipelineJobs(50);
    const reconciled = rows.map((row) => this.reconcileOrphanedJob(row));
    if (novelId) {
      return reconciled.filter((j) => j.novelId === novelId);
    }
    return reconciled;
  }

  public getJob(jobId: string): PipelineJobRecord | null {
    const active = this.activeRuns.get(jobId);
    if (active) {
      return { ...active.job };
    }
    const stored = this.getDb().getPipelineJob(jobId);
    if (!stored) return null;
    return this.reconcileOrphanedJob(stored);
  }

  private recordAndEmitEvent(run: ActiveJobRun, event: PipelineJobEvent): void {
    run.history.push(event);
    if (run.history.length > MAX_EVENT_HISTORY_PER_JOB) {
      run.history.splice(0, run.history.length - MAX_EVENT_HISTORY_PER_JOB);
    }
    run.emitter.emit('event', event);
  }

  private persistJobRecord(job: PipelineJobRecord): void {
    this.getDb().upsertPipelineJob({ ...job });
  }

  private archiveRun(jobId: string, run: ActiveJobRun): void {
    this.recentHistories.set(jobId, [...run.history]);
    while (this.recentHistories.size > MAX_RECENT_COMPLETED_HISTORIES) {
      const oldestKey = this.recentHistories.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentHistories.delete(oldestKey);
    }
    this.activeRuns.delete(jobId);
  }

  public startJob(
    input: StartPipelineJobInput
  ): { ok: true; job: PipelineJobRecord } | { ok: false; status: number; error: string } {
    const novelId = (input.novelId || '').trim();
    if (!novelId) {
      return { ok: false, status: 400, error: 'Не указан novelId для фоновой задачи.' };
    }

    for (const run of this.activeRuns.values()) {
      if (
        run.job.novelId === novelId &&
        (run.job.status === 'running' || run.job.status === 'queued')
      ) {
        return {
          ok: false,
          status: 409,
          error: `Для этой новеллы уже выполняется фоновая задача (${run.job.id}).`,
        };
      }
    }

    const db = this.getDb();
    const externalActive = db.findActiveJobForNovel(novelId, {
      reconcileSamePidOrphans: true,
      activeSamePidJobIds: new Set(this.activeRuns.keys()),
    });
    if (externalActive) {
      return {
        ok: false,
        status: 409,
        error: `Для этой новеллы уже выполняется фоновая/CLI-задача (${externalActive.id}, PID ${externalActive.ownerPid ?? 'unknown'}).`,
      };
    }

    const { novels } = db.readAllNovels();
    const novel = novels.find((n) => n.id === novelId);
    if (!novel) {
      return { ok: false, status: 404, error: `Новелла ${novelId} не найдена на сервере.` };
    }

    const validModes: PipelineJobMode[] = [
      'full_5_phase',
      'scout_only',
      'verify_and_repair',
      'glossary_repair',
      'polish_external',
      'retranslate_full',
    ];
    const mode: PipelineJobMode =
      input.mode && validModes.includes(input.mode) ? input.mode : 'full_5_phase';

    let targets: ChapterRecord[] = [];
    if (Array.isArray(input.targetChapterIds) && input.targetChapterIds.length > 0) {
      const requestedSet = new Set(input.targetChapterIds);
      targets = novel.chapters
        .filter((ch) => requestedSet.has(ch.id))
        .sort((a, b) => a.number - b.number);
    } else if (
      typeof input.startChapter === 'number' ||
      typeof input.endChapter === 'number'
    ) {
      const startNum = typeof input.startChapter === 'number' ? input.startChapter : 1;
      const endNum =
        typeof input.endChapter === 'number' ? input.endChapter : Number.MAX_SAFE_INTEGER;
      targets = novel.chapters
        .filter((ch) => ch.number >= startNum && ch.number <= endNum)
        .sort((a, b) => a.number - b.number);
    } else if (mode === 'glossary_repair' || mode === 'polish_external') {
      targets = novel.chapters
        .filter((ch) => Boolean(ch.rusText?.trim()))
        .sort((a, b) => a.number - b.number);
    } else {
      targets = novel.chapters
        .filter((ch) => !ch.translated || ch.status === 'quarantined')
        .sort((a, b) => a.number - b.number);
    }

    if (targets.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'Нет целевых глав для запуска фоновой обработки.',
      };
    }

    const now = this.nextIso();
    const job: PipelineJobRecord = {
      id: randomUUID(),
      novelId,
      mode,
      status: 'running',
      startChapter: targets[0].number,
      endChapter: targets[targets.length - 1].number,
      progressPct: 0,
      currentChapter: targets[0].number,
      completedChapters: 0,
      totalChapters: targets.length,
      quarantinedChapters: 0,
      ownerPid: process.pid,
      statsJson: null,
      errorText: null,
      createdAt: now,
      updatedAt: now,
    };

    const emitter = new EventEmitter();
    emitter.setMaxListeners(50);

    const run: ActiveJobRun = {
      job,
      controller: new AbortController(),
      emitter,
      history: [],
    };

    this.activeRuns.set(job.id, run);
    this.persistJobRecord(job);

    this.recordAndEmitEvent(run, {
      type: 'snapshot',
      jobId: job.id,
      timestamp: now,
      progressPct: 0,
      chapterNumber: targets[0].number,
      message: `Запущен пакет из ${targets.length} глав (${mode}, ${input.llmConfig.provider})`,
      job: { ...job },
    });

    const targetChapterIds = targets.map((c) => c.id);
    if (input.llmConfig.provider === 'antigravity_agent') {
      void this.executeAntigravityAgentJobAsync(run, novel, targetChapterIds, {
        mode,
        llmConfig: input.llmConfig,
      });
    } else {
      void this.executeJobAsync(run, novel, targetChapterIds, {
        mode,
        autoCanonEnabled: input.autoCanonEnabled ?? true,
        twoPassCriticEnabled: input.twoPassCriticEnabled ?? true,
        llmConfig: input.llmConfig,
      });
    }

    return { ok: true, job: { ...job } };
  }

  private async executeAntigravityAgentJobAsync(
    run: ActiveJobRun,
    novel: NovelProject,
    targetChapterIds: string[],
    opts: {
      mode: PipelineJobMode;
      llmConfig: LlmProviderConfig;
    }
  ): Promise<void> {
    const db = this.getDb();
    const initialRevisionById = new Map(
      novel.chapters.map((c) => [c.id, Number(c.revision || 1)])
    );
    const seenDoneIds = new Set<string>();
    const runner = this.agyRunnerOverride ?? defaultAgyAgentRunner;

    const syncProgressFromSqlite = () => {
      for (const chId of targetChapterIds) {
        if (seenDoneIds.has(chId)) continue;
        const found = db.getChapterById(novel.id, chId);
        if (!found) continue;
        const prevRev = initialRevisionById.get(chId) ?? 1;
        const curRev = Number(found.chapter.revision || 1);
        if (curRev > prevRev) {
          seenDoneIds.add(chId);
          const isQuarantined = found.chapter.status === 'quarantined';
          if (isQuarantined) run.job.quarantinedChapters += 1;
          else run.job.completedChapters += 1;
          run.job.currentChapter = found.chapter.number;
          run.job.progressPct = Math.min(
            99,
            Math.round((seenDoneIds.size / Math.max(1, run.job.totalChapters)) * 100)
          );
          const ts = this.nextIso();
          run.job.updatedAt = ts;
          this.persistJobRecord(run.job);
          this.recordAndEmitEvent(run, {
            type: isQuarantined ? 'chapter_quarantined' : 'chapter_done',
            jobId: run.job.id,
            timestamp: ts,
            progressPct: run.job.progressPct,
            chapterId: chId,
            chapterNumber: found.chapter.number,
            message: isQuarantined
              ? `Глава ${found.chapter.number} переведена в карантин (Antigravity MCP)`
              : `Глава ${found.chapter.number} готова (${found.chapter.wordCountRus} сл., Antigravity MCP)`,
            job: { ...run.job },
          });
        }
      }
    };

    const pollTimer = setInterval(syncProgressFromSqlite, 1500);
    try {
      await runner({
        novel,
        targetChapterIds,
        mode: opts.mode,
        llmConfig: opts.llmConfig,
        signal: run.controller.signal,
        onLog: (phase, message) => {
          const ts = this.nextIso();
          run.job.updatedAt = ts;
          this.recordAndEmitEvent(run, {
            type: 'phase',
            jobId: run.job.id,
            timestamp: ts,
            progressPct: run.job.progressPct,
            phase,
            message,
            job: { ...run.job },
          });
          syncProgressFromSqlite();
        },
      });

      syncProgressFromSqlite();

      const endTs = this.nextIso();
      if (run.controller.signal.aborted || run.job.status === 'cancelled') {
        run.job.status = 'cancelled';
        run.job.currentChapter = null;
        run.job.updatedAt = endTs;
        this.persistJobRecord(run.job);
        this.recordAndEmitEvent(run, {
          type: 'cancelled',
          jobId: run.job.id,
          timestamp: endTs,
          progressPct: run.job.progressPct,
          message: 'Задача Antigravity остановлена пользователем.',
          job: { ...run.job },
        });
        return;
      }

      run.job.status = 'completed';
      run.job.progressPct = 100;
      run.job.currentChapter = null;
      run.job.statsJson = JSON.stringify({
        provider: 'antigravity_agent',
        mode: opts.mode,
        completedChapters: run.job.completedChapters,
        quarantinedChapters: run.job.quarantinedChapters,
      });
      run.job.updatedAt = endTs;
      this.persistJobRecord(run.job);
      this.recordAndEmitEvent(run, {
        type: 'completed',
        jobId: run.job.id,
        timestamp: endTs,
        progressPct: 100,
        message: `Antigravity завершил пакет (${opts.mode}): готово ${run.job.completedChapters}, в карантине ${run.job.quarantinedChapters}.`,
        job: { ...run.job },
      });
    } catch (err: unknown) {
      const failTs = this.nextIso();
      if (run.controller.signal.aborted || run.job.status === 'cancelled') {
        run.job.status = 'cancelled';
        run.job.currentChapter = null;
        run.job.updatedAt = failTs;
        this.persistJobRecord(run.job);
        this.recordAndEmitEvent(run, {
          type: 'cancelled',
          jobId: run.job.id,
          timestamp: failTs,
          progressPct: run.job.progressPct,
          message: 'Задача Antigravity остановлена пользователем.',
          job: { ...run.job },
        });
      } else {
        const msg = err instanceof Error ? err.message : 'Ошибка выполнения Antigravity Agent';
        run.job.status = 'failed';
        run.job.currentChapter = null;
        run.job.errorText = msg;
        run.job.updatedAt = failTs;
        this.persistJobRecord(run.job);
        this.recordAndEmitEvent(run, {
          type: 'failed',
          jobId: run.job.id,
          timestamp: failTs,
          progressPct: run.job.progressPct,
          message: msg,
          job: { ...run.job },
        });
      }
    } finally {
      clearInterval(pollTimer);
      this.archiveRun(run.job.id, run);
    }
  }

  private async executeJobAsync(
    run: ActiveJobRun,
    novel: NovelProject,
    targetChapterIds: string[],
    opts: {
      mode: PipelineJobMode;
      autoCanonEnabled: boolean;
      twoPassCriticEnabled: boolean;
      llmConfig: LlmProviderConfig;
    }
  ): Promise<void> {
    const db = this.getDb();
    const chapterNumberById = new Map(novel.chapters.map((c) => [c.id, c.number]));
    const targetChapterIdSet = new Set(targetChapterIds);
    const initialChapterRevisions = new Map(
      novel.chapters.map((c) => [c.id, Number(c.revision || 1)])
    );
    const committedChapterRevisions = new Map<string, number>();
    const conflictedChapterIds = new Set<string>();
    let processedCount = 0;

    // Protect existing RUS files before modifying or retranslating chapters
    if (
      novel.folderBinding &&
      (opts.mode === 'glossary_repair' ||
        opts.mode === 'polish_external' ||
        opts.mode === 'retranslate_full')
    ) {
      try {
        const layout = resolveNovelFolderLayout(novel);
        for (const ch of novel.chapters) {
          if (targetChapterIdSet.has(ch.id) && ch.rusText?.trim()) {
            backupRusBeforeRewrite(layout, ch);
          }
        }
      } catch {
        // Non-fatal backup warning
      }
    }

    try {
      const transport = new ServerPipelineExecutionAdapter(opts.llmConfig);
      const batchRes = await runPipelineBatchOnNovel({
        novel,
        targetChapterIds,
        mode: opts.mode,
        autoCanonEnabled: opts.autoCanonEnabled,
        twoPassCriticEnabled: opts.twoPassCriticEnabled,
        llmConfig: opts.llmConfig,
        transport,
        signal: run.controller.signal,
        shouldAbort: () => run.controller.signal.aborted,
        onProgress: (event) => {
          const ts = this.nextIso();

          if (event.type === 'chapter_start') {
            const chapNum = chapterNumberById.get(event.chapterId) ?? null;
            run.job.currentChapter = chapNum;
            run.job.updatedAt = ts;
            this.persistJobRecord(run.job);
            this.recordAndEmitEvent(run, {
              type: 'phase',
              jobId: run.job.id,
              timestamp: ts,
              progressPct: run.job.progressPct,
              chapterId: event.chapterId,
              chapterNumber: chapNum ?? undefined,
              phase: `Глава ${chapNum ?? event.chapterId}`,
              message: `Старт обработки главы ${chapNum ?? event.chapterId}`,
              job: { ...run.job },
            });
            return;
          }

          if (event.type === 'phase_step') {
            run.job.updatedAt = ts;
            this.recordAndEmitEvent(run, {
              type: 'phase',
              jobId: run.job.id,
              timestamp: ts,
              progressPct: run.job.progressPct,
              chapterId: event.chapterId,
              chapterNumber: run.job.currentChapter ?? undefined,
              phase: event.label,
              message: `Фаза ${event.step}/5: ${event.label}`,
              job: { ...run.job },
            });
            return;
          }

          if (event.type === 'chapter_complete') {
            const isQuarantined = event.chapter.status === 'quarantined';
            let skippedByUserConflict = false;
            try {
              const patchRes = db.patchChapterAtomic(
                novel.id,
                event.chapterId,
                () => event.chapter,
                {
                  expectedRevision: initialChapterRevisions.get(event.chapterId),
                  syncJsonMirror: 'debounced',
                }
              );
              committedChapterRevisions.set(event.chapterId, patchRes.revision);
            } catch (patchErr) {
              if (patchErr instanceof DiskDatabaseConflictError) {
                conflictedChapterIds.add(event.chapterId);
                skippedByUserConflict = true;
              } else {
                console.error(
                  `[JobBroker ${run.job.id}] Failed to persist chapter ${event.chapterId}:`,
                  patchErr
                );
              }
            }

            // Mirror completed chapter into bound RUS/ + EXPORT/ or QUARANTINE/ folders
            if (!skippedByUserConflict && novel.folderBinding) {
              try {
                if (isQuarantined) {
                  writeQuarantinedChapterToFolder(
                    novel,
                    event.chapter,
                    event.chapter.quarantineReason || 'QA gate failed',
                    []
                  );
                } else if (event.chapter.rusText?.trim()) {
                  writeVerifiedChapterToFolders(novel, event.chapter);
                }
              } catch {
                // Keep SQLite commit authoritative even if disk mirror fails
              }
            }

            processedCount++;
            if (isQuarantined && !skippedByUserConflict) {
              run.job.quarantinedChapters += 1;
            } else if (!skippedByUserConflict) {
              run.job.completedChapters += 1;
            }

            const pct = Math.min(
              99,
              Math.round((processedCount / Math.max(1, run.job.totalChapters)) * 100)
            );
            run.job.progressPct = pct;
            run.job.currentChapter = event.chapter.number;
            run.job.updatedAt = ts;
            this.persistJobRecord(run.job);

            this.recordAndEmitEvent(run, {
              type: isQuarantined ? 'chapter_quarantined' : 'chapter_done',
              jobId: run.job.id,
              timestamp: ts,
              progressPct: pct,
              chapterId: event.chapterId,
              chapterNumber: event.chapter.number,
              message: skippedByUserConflict
                ? `Глава ${event.chapter.number}: сохранена пользовательская правка (OCC конфликт ревизии)`
                : isQuarantined
                  ? `Глава ${event.chapter.number} переведена в карантин: ${event.chapter.quarantineReason || 'сбой LLM'}`
                  : `Глава ${event.chapter.number} обработана (${event.chapter.wordCountRus} сл.)`,
              job: { ...run.job },
            });
          }
        },
      });

      if (batchRes?.updatedNovel) {
        db.commitBatchNovelResult({
          novelId: novel.id,
          updatedNovel: batchRes.updatedNovel,
          targetChapterIds: targetChapterIdSet,
          initialChapterRevisions,
          committedChapterRevisions,
          conflictedChapterIds,
          syncJsonMirror: true,
        });
      }

      const endTs = this.nextIso();
      if (run.controller.signal.aborted || run.job.status === 'cancelled') {
        run.job.status = 'cancelled';
        run.job.currentChapter = null;
        run.job.updatedAt = endTs;
        this.persistJobRecord(run.job);
        this.recordAndEmitEvent(run, {
          type: 'cancelled',
          jobId: run.job.id,
          timestamp: endTs,
          progressPct: run.job.progressPct,
          message: 'Фоновая задача остановлена пользователем.',
          job: { ...run.job },
        });
        return;
      }

      run.job.status = 'completed';
      run.job.progressPct = 100;
      run.job.currentChapter = null;
      run.job.statsJson = JSON.stringify({
        processedChaptersCount: batchRes.processedChaptersCount,
        completedChapters: run.job.completedChapters,
        quarantinedChapters: run.job.quarantinedChapters,
      });
      run.job.updatedAt = endTs;
      this.persistJobRecord(run.job);

      this.recordAndEmitEvent(run, {
        type: 'completed',
        jobId: run.job.id,
        timestamp: endTs,
        progressPct: 100,
        message: `Пакет завершён: готово ${run.job.completedChapters}, в карантине ${run.job.quarantinedChapters}.`,
        job: { ...run.job },
      });
    } catch (err: unknown) {
      const failTs = this.nextIso();
      if (run.controller.signal.aborted || run.job.status === 'cancelled') {
        run.job.status = 'cancelled';
        run.job.currentChapter = null;
        run.job.updatedAt = failTs;
        this.persistJobRecord(run.job);
        this.recordAndEmitEvent(run, {
          type: 'cancelled',
          jobId: run.job.id,
          timestamp: failTs,
          progressPct: run.job.progressPct,
          message: 'Фоновая задача остановлена пользователем.',
          job: { ...run.job },
        });
      } else {
        const msg = err instanceof Error ? err.message : 'Неизвестная ошибка фонового конвейера';
        run.job.status = 'failed';
        run.job.currentChapter = null;
        run.job.errorText = msg;
        run.job.updatedAt = failTs;
        this.persistJobRecord(run.job);
        this.recordAndEmitEvent(run, {
          type: 'failed',
          jobId: run.job.id,
          timestamp: failTs,
          progressPct: run.job.progressPct,
          message: msg,
          job: { ...run.job },
        });
      }
    } finally {
      this.archiveRun(run.job.id, run);
    }
  }

  public cancelJob(jobId: string): PipelineJobRecord | null {
    const active = this.activeRuns.get(jobId);
    if (active) {
      if (!active.controller.signal.aborted) {
        active.controller.abort();
      }
      if (active.job.status === 'running' || active.job.status === 'queued') {
        active.job.status = 'cancelled';
        active.job.updatedAt = this.nextIso();
        this.persistJobRecord(active.job);
        this.recordAndEmitEvent(active, {
          type: 'cancelled',
          jobId: active.job.id,
          timestamp: active.job.updatedAt,
          progressPct: active.job.progressPct,
          message: 'Запрошена остановка фоновой задачи...',
          job: { ...active.job },
        });
      }
      return { ...active.job };
    }

    const stored = this.getDb().getPipelineJob(jobId);
    if (!stored) return null;
    if (stored.status === 'running' || stored.status === 'queued') {
      const updated: PipelineJobRecord = {
        ...stored,
        status: 'cancelled',
        updatedAt: this.nextIso(),
      };
      this.persistJobRecord(updated);
      return updated;
    }
    return stored;
  }

  public subscribe(
    jobId: string,
    listener: (event: PipelineJobEvent) => void
  ): {
    job: PipelineJobRecord | null;
    history: PipelineJobEvent[];
    unsubscribe: () => void;
  } {
    const active = this.activeRuns.get(jobId);
    if (active) {
      active.emitter.on('event', listener);
      return {
        job: { ...active.job },
        history: [...active.history],
        unsubscribe: () => {
          active.emitter.off('event', listener);
        },
      };
    }

    const stored = this.getJob(jobId);
    const recentHistory = this.recentHistories.get(jobId) ?? [];
    return {
      job: stored,
      history: [...recentHistory],
      unsubscribe: () => {},
    };
  }
}

const globalForBroker = globalThis as unknown as {
  __canonStudioJobBroker?: StudioPipelineJobBroker;
};

export function getStudioJobBroker(): StudioPipelineJobBroker {
  if (!globalForBroker.__canonStudioJobBroker) {
    globalForBroker.__canonStudioJobBroker = new StudioPipelineJobBroker();
  }
  return globalForBroker.__canonStudioJobBroker;
}
