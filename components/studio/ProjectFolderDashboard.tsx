'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  FolderSync,
  FolderOpen,
  Play,
  Download,
  ShieldAlert,
  Wrench,
  Sparkles,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import type {
  ExternalTranslationAuditSummary,
  LlmProviderConfig,
  PipelineJobMode,
} from '@/lib/pipeline-types';
import type { NovelProject } from '@/lib/seed-data';

interface FolderStatusPayload {
  novelId: string;
  novelTitle: string;
  layout: {
    engDir: string;
    rusDir: string;
    exportDir: string;
    quarantineDir: string;
    backupDir: string;
  };
  engDirExists: boolean;
  rusDirExists: boolean;
  engFileCount: number;
  rusFileCount: number;
  quarantineFileCount: number;
  glossaryReviewCount: number;
  totalChaptersInDb: number;
  verifiedCount: number;
  translatedCount: number;
  pendingCount: number;
  quarantinedCount: number;
  newInEngCount: number;
  modifiedInEngCount: number;
  externalRusOnlyCount: number;
  lastSyncedAt: string | null;
}

interface AgyCliStatus {
  available: boolean;
  version: string | null;
}

interface ProjectFolderDashboardProps {
  novels: NovelProject[];
  activeNovel: NovelProject;
  onSelectNovel: (novelId: string) => void;
  onNovelUpdatedFromServer: (updatedNovel: NovelProject) => void;
  onStartChaptersPipeline: (chapterIds: string[], mode: PipelineJobMode) => void;
  onOpenLlmSettings: () => void;
  llmConfig: LlmProviderConfig;
  isRunningPipeline: boolean;
  selectedChapterIds: string[];
  onNotify: (kind: 'success' | 'info' | 'error', msg: string) => void;
}

export function ProjectFolderDashboard({
  novels,
  activeNovel,
  onSelectNovel,
  onNovelUpdatedFromServer,
  onStartChaptersPipeline,
  onOpenLlmSettings,
  llmConfig,
  isRunningPipeline,
  selectedChapterIds,
  onNotify,
}: ProjectFolderDashboardProps) {
  const [folderStatus, setFolderStatus] = useState<FolderStatusPayload | null>(null);
  const [allStatuses, setAllStatuses] = useState<Record<string, FolderStatusPayload>>({});
  const [agyCli, setAgyCli] = useState<AgyCliStatus | null>(null);
  const [isLoadingStatus, setIsLoadingStatus] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isAuditing, setIsAuditing] = useState(false);
  const [showFolderSettings, setShowFolderSettings] = useState(false);
  const [showAuditTools, setShowAuditTools] = useState(false);
  const boundEngDir = activeNovel.folderBinding?.engDir || '';
  const boundRusDir = activeNovel.folderBinding?.rusDir || '';
  const novelBindingKey = `${activeNovel.id}|${boundEngDir}|${boundRusDir}`;
  const [prevNovelBindingKey, setPrevNovelBindingKey] = useState(novelBindingKey);
  const [engDirInput, setEngDirInput] = useState(boundEngDir);
  const [rusDirInput, setRusDirInput] = useState(boundRusDir);
  const [auditSummary, setAuditSummary] = useState<ExternalTranslationAuditSummary | null>(null);

  if (prevNovelBindingKey !== novelBindingKey) {
    setPrevNovelBindingKey(novelBindingKey);
    setEngDirInput(boundEngDir);
    setRusDirInput(boundRusDir);
    setAuditSummary(null);
  }

  const applyStatusesResponse = useCallback(
    (data: { agyCli?: AgyCliStatus; statuses?: FolderStatusPayload[] }) => {
      if (data.agyCli) setAgyCli(data.agyCli);
      if (Array.isArray(data.statuses)) {
        const map: Record<string, FolderStatusPayload> = {};
        for (const st of data.statuses) {
          map[st.novelId] = st;
        }
        setAllStatuses(map);
        if (map[activeNovel.id]) {
          setFolderStatus(map[activeNovel.id]);
          if (!boundEngDir) {
            setEngDirInput(map[activeNovel.id].layout.engDir);
          }
          if (!boundRusDir) {
            setRusDirInput(map[activeNovel.id].layout.rusDir);
          }
        }
      }
    },
    [activeNovel.id, boundEngDir, boundRusDir]
  );

  const fetchStatuses = useCallback(async () => {
    setIsLoadingStatus(true);
    try {
      const res = await fetch('/api/folders', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as {
        ok?: boolean;
        agyCli?: AgyCliStatus;
        statuses?: FolderStatusPayload[];
      };
      applyStatusesResponse(data);
    } catch {
      // Ignore offline/initial fetch error
    } finally {
      setIsLoadingStatus(false);
    }
  }, [applyStatusesResponse]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/folders', { cache: 'no-store' });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          ok?: boolean;
          agyCli?: AgyCliStatus;
          statuses?: FolderStatusPayload[];
        };
        if (!cancelled) {
          applyStatusesResponse(data);
        }
      } catch {
        // Ignore offline/initial fetch error
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyStatusesResponse]);

  const handleSaveFolderBinding = async (resetToDefault = false) => {
    try {
      const res = await fetch('/api/folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'bind_folders',
          novelId: activeNovel.id,
          engDir: resetToDefault ? '' : engDirInput.trim(),
          rusDir: resetToDefault ? '' : rusDirInput.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        onNotify('error', data.error || 'Не удалось сохранить привязку папок');
        return;
      }
      if (data.novel) onNovelUpdatedFromServer(data.novel);
      if (data.status) {
        setFolderStatus(data.status);
        setEngDirInput(data.status.layout.engDir);
        setRusDirInput(data.status.layout.rusDir);
      }
      setShowFolderSettings(false);
      onNotify('success', 'Папки ENG/ и RUS/ сохранены для проекта');
    } catch {
      onNotify('error', 'Ошибка сети при сохранении папок');
    }
  };

  const handleSyncFolders = async () => {
    setIsSyncing(true);
    try {
      const res = await fetch('/api/folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'sync',
          novelId: activeNovel.id,
          engDir: engDirInput.trim() || undefined,
          rusDir: rusDirInput.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        onNotify('error', data.error || 'Ошибка синхронизации папок');
        return;
      }
      if (data.novel) onNovelUpdatedFromServer(data.novel);
      if (data.status) setFolderStatus(data.status);
      if (data.agyCli) setAgyCli(data.agyCli);

      const parts = [
        data.importedNewCount > 0 ? `+${data.importedNewCount} новых из ENG/` : null,
        data.attachedExternalRusCount > 0
          ? `${data.attachedExternalRusCount} внешних из RUS/`
          : null,
        data.updatedFromEngCount > 0 ? `${data.updatedFromEngCount} обновлено` : null,
      ].filter(Boolean);
      onNotify(
        'success',
        parts.length > 0
          ? `Синхронизация завершена: ${parts.join(', ')}`
          : 'Папки ENG/ ↔ RUS/ синхронизированы, новых изменений нет'
      );
      void fetchStatuses();
    } catch {
      onNotify('error', 'Не удалось синхронизировать папки');
    } finally {
      setIsSyncing(false);
    }
  };

  const handleExportFolders = async () => {
    setIsExporting(true);
    try {
      const res = await fetch('/api/folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'export_rus',
          novelId: activeNovel.id,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        onNotify('error', data.error || 'Ошибка выгрузки в RUS/');
        return;
      }
      if (data.status) setFolderStatus(data.status);
      onNotify(
        'success',
        `Выгружено ${data.exportedChaptersCount} гл. в RUS/ и ${data.exportFilesCount} Rulate-пакетов в EXPORT/`
      );
    } catch {
      onNotify('error', 'Ошибка сети при выгрузке папок');
    } finally {
      setIsExporting(false);
    }
  };

  const handleAuditTranslated = async () => {
    setIsAuditing(true);
    setShowAuditTools(true);
    try {
      const res = await fetch('/api/folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'audit_translated',
          novelId: activeNovel.id,
          targetChapterIds: selectedChapterIds.length > 0 ? selectedChapterIds : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        onNotify('error', data.error || 'Не удалось выполнить аудит переведённых глав');
        return;
      }
      setAuditSummary(data.audit as ExternalTranslationAuditSummary);
      const a = data.audit as ExternalTranslationAuditSummary;
      onNotify(
        a.glossaryIssueChapterIds.length === 0 && a.qualityIssueChapterIds.length === 0
          ? 'success'
          : 'info',
        `Проверено ${a.totalTranslated} гл.: чистые ${a.passedCount}, термины/род ${a.glossaryIssueChapterIds.length}, качество перевода ${a.qualityIssueChapterIds.length}`
      );
    } catch {
      onNotify('error', 'Ошибка сети при аудите переведённых глав');
    } finally {
      setIsAuditing(false);
    }
  };

  // Compute live counts directly from activeNovel (always in sync even before folder API returns)
  const totalChapters = activeNovel.chapters.length;
  const verifiedChapters = activeNovel.chapters.filter((c) => c.verified && c.status !== 'quarantined');
  const translatedChapters = activeNovel.chapters.filter(
    (c) => (c.translated || Boolean(c.rusText?.trim())) && c.status !== 'quarantined'
  );
  const pendingChapters = activeNovel.chapters.filter(
    (c) => (!c.translated && !c.rusText?.trim()) || c.status === 'pending'
  );
  const quarantinedChapters = activeNovel.chapters.filter((c) => c.status === 'quarantined');
  const progressPct =
    totalChapters > 0 ? Math.round((translatedChapters.length / totalChapters) * 100) : 0;
  const verifiedPct =
    totalChapters > 0 ? Math.round((verifiedChapters.length / totalChapters) * 100) : 0;

  const glossaryRepairTargets =
    selectedChapterIds.length > 0
      ? selectedChapterIds
      : auditSummary && auditSummary.glossaryIssueChapterIds.length > 0
        ? auditSummary.glossaryIssueChapterIds
        : translatedChapters.map((c) => c.id);

  const polishTargets =
    selectedChapterIds.length > 0
      ? selectedChapterIds
      : auditSummary && auditSummary.qualityIssueChapterIds.length > 0
        ? auditSummary.qualityIssueChapterIds
        : translatedChapters.map((c) => c.id);

  const retranslateTargets =
    selectedChapterIds.length > 0
      ? selectedChapterIds
      : auditSummary && auditSummary.retranslateRecommendedChapterIds.length > 0
        ? auditSummary.retranslateRecommendedChapterIds
        : auditSummary && auditSummary.qualityIssueChapterIds.length > 0
          ? auditSummary.qualityIssueChapterIds
          : translatedChapters.map((c) => c.id);

  const isAuditSectionOpen =
    translatedChapters.length > 0 &&
    (showAuditTools || Boolean(auditSummary) || selectedChapterIds.length > 0);

  return (
    <section
      aria-label="Синхронизация папок ENG и RUS и аудит переводов"
      className="rounded-xl border border-[#F2EFE9]/[0.08] bg-[#141418] p-4 sm:p-5 space-y-4"
    >
      {/* Multi-Project Switcher — Only rendered when workspace holds >1 novel */}
      {novels.length > 1 && (
        <div className="flex flex-wrap items-center gap-2 pb-3 border-b border-[#F2EFE9]/[0.08]">
          {novels.map((n) => {
            const st = allStatuses[n.id];
            const total = st?.totalChaptersInDb ?? n.chapters.length;
            const done =
              st?.translatedCount ??
              n.chapters.filter((c) => c.translated || Boolean(c.rusText?.trim())).length;
            const pending = Math.max(0, total - done);
            const isActive = n.id === activeNovel.id;
            return (
              <button
                key={n.id}
                type="button"
                onClick={() => onSelectNovel(n.id)}
                className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-[13px] transition-colors ${
                  isActive
                    ? 'border-[#D69E36] bg-[#D69E36]/12 text-[#F2EFE9] font-semibold'
                    : 'border-[#F2EFE9]/[0.08] bg-[#101014] text-[#B8B4AC] hover:border-[#F2EFE9]/[0.2] hover:text-[#F2EFE9]'
                }`}
              >
                <span className="truncate max-w-[190px]">{n.rusTitle || n.name}</span>
                <span className="text-[13px] tabular-nums text-[#6EE7B7]">
                  {done}/{total}
                </span>
                {pending > 0 && (
                  <span className="text-[13px] tabular-nums text-[#E3AE48]">
                    · {pending} ждут
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Progress Strip & Live Folder Telemetry */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 text-[13px] tabular-nums">
          <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1">
            <span className="text-[#6EE7B7] font-medium">
              Переведено: {translatedChapters.length}/{totalChapters} ({progressPct}%)
            </span>
            <span aria-hidden="true" className="text-[#8E8A82]">·</span>
            <span className="text-[#B8B4AC]">
              QA: <strong className="font-medium text-[#F2EFE9]">{verifiedChapters.length}</strong>
            </span>
            <span aria-hidden="true" className="text-[#8E8A82]">·</span>
            <span className="text-[#E3AE48]">
              Ждут перевода: <strong className="font-medium">{pendingChapters.length}</strong>
            </span>
            {quarantinedChapters.length > 0 && (
              <>
                <span aria-hidden="true" className="text-[#8E8A82]">·</span>
                <span className="text-[#FDA4AF]">
                  Карантин: <strong className="font-medium">{quarantinedChapters.length}</strong>
                </span>
              </>
            )}
            {folderStatus && folderStatus.newInEngCount > 0 && (
              <>
                <span aria-hidden="true" className="text-[#8E8A82]">·</span>
                <span className="text-[#E3AE48]">
                  Новых в ENG/: <strong className="font-medium">+{folderStatus.newInEngCount}</strong>
                </span>
              </>
            )}
            {folderStatus && folderStatus.modifiedInEngCount > 0 && (
              <>
                <span aria-hidden="true" className="text-[#8E8A82]">·</span>
                <span className="text-[#E3AE48]">
                  Изменены в ENG/: <strong className="font-medium">{folderStatus.modifiedInEngCount}</strong>
                </span>
              </>
            )}
            {folderStatus && folderStatus.glossaryReviewCount > 0 && (
              <>
                <span aria-hidden="true" className="text-[#8E8A82]">·</span>
                <span className="text-[#B8B4AC]">
                  На ревью: <strong className="font-medium text-[#F2EFE9]">{folderStatus.glossaryReviewCount}</strong>
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-3 text-[13px]">
            {isLoadingStatus && (
              <span className="text-[#8E8A82]">Сканирование папок...</span>
            )}
            {llmConfig.provider === 'antigravity_agent' && agyCli && (
              <button
                type="button"
                onClick={onOpenLlmSettings}
                className={`font-medium hover:underline underline-offset-4 ${
                  agyCli.available ? 'text-[#6EE7B7]' : 'text-[#E3AE48]'
                }`}
              >
                {agyCli.available ? 'agy готов' : 'agy не в PATH'}
              </button>
            )}
          </div>
        </div>

        <div
          className="h-1.5 w-full overflow-hidden rounded-[2px] bg-[#F2EFE9]/[0.08]"
          role="progressbar"
          aria-valuenow={progressPct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Прогресс перевода произведения"
        >
          <div className="relative h-full w-full">
            <div
              className="absolute inset-y-0 left-0 bg-[#D69E36]/70 transition-[width] duration-300"
              style={{ width: `${progressPct}%` }}
            />
            <div
              className="absolute inset-y-0 left-0 bg-[#52C79A] transition-[width] duration-300"
              style={{ width: `${verifiedPct}%` }}
            />
          </div>
        </div>
      </div>

      {/* Folder Actions Row — Secondary Accent so Main Pipeline Bar Keeps Single Primary CTA */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={isSyncing || isRunningPipeline}
            onClick={handleSyncFolders}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#F2EFE9]/[0.12] bg-[#1B1B21] px-3 py-1.5 text-[13px] font-medium text-[#F2EFE9] hover:border-[#D69E36]/50 disabled:opacity-50 transition-colors"
          >
            <FolderSync className="h-3.5 w-3.5 text-[#D69E36]" aria-hidden="true" />
            <span>{isSyncing ? 'Синхронизация...' : 'Синхронизировать ENG/ ↔ RUS/'}</span>
          </button>

          <button
            type="button"
            disabled={isRunningPipeline || pendingChapters.length === 0}
            onClick={() =>
              onStartChaptersPipeline(
                pendingChapters.map((c) => c.id),
                'full_5_phase'
              )
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#D69E36]/45 bg-[#D69E36]/12 px-3 py-1.5 text-[13px] font-medium text-[#E3AE48] hover:bg-[#D69E36]/20 disabled:opacity-45 transition-colors tabular-nums"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Перевести новые ({pendingChapters.length})</span>
          </button>

          <button
            type="button"
            disabled={isExporting || translatedChapters.length === 0}
            onClick={handleExportFolders}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#F2EFE9]/[0.1] bg-[#101014] px-3 py-1.5 text-[13px] font-medium text-[#B8B4AC] hover:border-[#F2EFE9]/[0.22] hover:text-[#F2EFE9] disabled:opacity-45 transition-colors"
          >
            <Download className="h-3.5 w-3.5 text-[#6EE7B7]" aria-hidden="true" />
            <span>{isExporting ? 'Выгрузка...' : 'Выгрузить в RUS/'}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {translatedChapters.length > 0 && (
            <button
              type="button"
              aria-expanded={isAuditSectionOpen}
              onClick={() => setShowAuditTools((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[13px] font-medium transition-colors ${
                isAuditSectionOpen
                  ? 'border-[#D69E36]/50 bg-[#1B1B21] text-[#F2EFE9]'
                  : 'border-[#F2EFE9]/[0.09] bg-[#101014] text-[#B8B4AC] hover:text-[#F2EFE9]'
              }`}
            >
              <ShieldAlert className="h-3.5 w-3.5 text-[#D69E36]" aria-hidden="true" />
              <span>Аудит перевода</span>
              {isAuditSectionOpen ? (
                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
          )}

          <button
            type="button"
            aria-expanded={showFolderSettings}
            onClick={() => setShowFolderSettings((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[13px] font-medium transition-colors ${
              showFolderSettings
                ? 'border-[#D69E36]/50 bg-[#1B1B21] text-[#F2EFE9]'
                : 'border-[#F2EFE9]/[0.09] bg-[#101014] text-[#B8B4AC] hover:text-[#F2EFE9]'
            }`}
          >
            <FolderOpen className="h-3.5 w-3.5 text-[#D69E36]" aria-hidden="true" />
            <span>Папки ENG / RUS</span>
            {showFolderSettings ? (
              <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {/* Collapsible Folder Binding Config — Flat Divided Section (Zero Nested Card) */}
      {showFolderSettings && (
        <div className="pt-4 border-t border-[#F2EFE9]/[0.08] space-y-3.5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <div>
              <label
                htmlFor="folder-eng-dir"
                className="block text-[13px] font-medium text-[#B8B4AC] mb-1.5"
              >
                Папка исходников (<code className="font-mono text-[#E3AE48]">ENG/</code>: .txt, .md, .epub)
              </label>
              <input
                id="folder-eng-dir"
                type="text"
                value={engDirInput}
                onChange={(e) => setEngDirInput(e.target.value)}
                placeholder="data/novels/my-novel/ENG или E:\Projects\kod\Novel_ENG"
                className="w-full rounded-lg border border-[#F2EFE9]/[0.1] bg-[#101014] px-3 py-2 font-mono text-[13px] text-[#F2EFE9] placeholder:text-[#8E8A82] focus:border-[#D69E36] focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor="folder-rus-dir"
                className="block text-[13px] font-medium text-[#B8B4AC] mb-1.5"
              >
                Папка переводов (<code className="font-mono text-[#E3AE48]">RUS/</code>, бэкап в{' '}
                <code className="font-mono text-[#B8B4AC]">RUS_BACKUP_ORIGINAL/</code>)
              </label>
              <input
                id="folder-rus-dir"
                type="text"
                value={rusDirInput}
                onChange={(e) => setRusDirInput(e.target.value)}
                placeholder="data/novels/my-novel/RUS или E:\Projects\kod\Novel_RUS"
                className="w-full rounded-lg border border-[#F2EFE9]/[0.1] bg-[#101014] px-3 py-2 font-mono text-[13px] text-[#F2EFE9] placeholder:text-[#8E8A82] focus:border-[#D69E36] focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <span className="text-[13px] text-[#8E8A82]">
              Совместимо с парами папок <code className="font-mono text-[#B8B4AC]">perevod2</code>. Rulate-пакеты пишутся рядом в{' '}
              <code className="font-mono text-[#B8B4AC]">EXPORT/</code>.
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleSaveFolderBinding(true)}
                className="rounded-lg border border-[#F2EFE9]/[0.1] px-3 py-1.5 text-[13px] text-[#B8B4AC] hover:text-[#F2EFE9] transition-colors"
              >
                По умолчанию
              </button>
              <button
                type="button"
                onClick={() => handleSaveFolderBinding(false)}
                className="rounded-lg bg-[#D69E36] px-3.5 py-1.5 text-[13px] font-semibold text-[#11100D] hover:bg-[#E3AE48] transition-colors"
              >
                Сохранить пути
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Collapsible Audit & Repair Section — Flat Divided Section (Zero Nested Card) */}
      {isAuditSectionOpen && (
        <div className="pt-4 border-t border-[#F2EFE9]/[0.08] space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="text-sm font-semibold text-[#F2EFE9]">
                Аудит и ремонт переведённых глав{' '}
                {selectedChapterIds.length > 0
                  ? `(выбрано ${selectedChapterIds.length})`
                  : `(${translatedChapters.length} гл.)`}
              </div>
              <p className="text-[13px] text-[#8E8A82]">
                Проверяет переводы по 20 правилам QA и PROSE_GATE. Перед правками сохраняет бэкап в{' '}
                <code className="font-mono text-[#B8B4AC]">RUS_BACKUP_ORIGINAL/</code>.
              </p>
            </div>

            <button
              type="button"
              disabled={isAuditing || isRunningPipeline}
              onClick={handleAuditTranslated}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#D69E36]/45 bg-[#D69E36]/12 px-3.5 py-1.5 text-[13px] font-medium text-[#E3AE48] hover:bg-[#D69E36]/20 disabled:opacity-50 transition-colors"
            >
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{isAuditing ? 'Аудит...' : 'Проверить термины и качество'}</span>
            </button>
          </div>

          {auditSummary && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-l-2 border-[#D69E36]/55 pl-3.5 py-1 text-[13px] tabular-nums">
              <span className="text-[#6EE7B7] font-medium">
                Чистые: {auditSummary.passedCount}/{auditSummary.totalTranslated}
              </span>
              <span className="text-[#E3AE48] font-medium">
                Термины и род: {auditSummary.glossaryIssueChapterIds.length} гл.
              </span>
              <span className="text-[#B8B4AC]">
                Качество и стиль: {auditSummary.qualityIssueChapterIds.length} гл.
              </span>
              {auditSummary.retranslateRecommendedChapterIds.length > 0 && (
                <span className="text-[#FDA4AF] font-medium inline-flex items-center gap-1">
                  <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    Переперевод: {auditSummary.retranslateRecommendedChapterIds.length} гл.
                  </span>
                </span>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isRunningPipeline || glossaryRepairTargets.length === 0}
              onClick={() => onStartChaptersPipeline(glossaryRepairTargets, 'glossary_repair')}
              title="Не переписывает хороший текст: синхронизирует глоссарий, падежи и род персонажей"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#52C79A]/40 bg-[#52C79A]/10 px-3 py-1.5 text-[13px] font-medium text-[#6EE7B7] hover:bg-[#52C79A]/18 disabled:opacity-45 transition-colors tabular-nums"
            >
              <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Починить термины и глоссарий ({glossaryRepairTargets.length})</span>
            </button>

            <button
              type="button"
              disabled={isRunningPipeline || polishTargets.length === 0}
              onClick={() => onStartChaptersPipeline(polishTargets, 'polish_external')}
              title="Оставляет основу внешнего перевода, прогоняет Pass 2 Критик + Mechanical Gate + Pass 3 Слепой Стилист"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#D69E36]/40 bg-[#D69E36]/10 px-3 py-1.5 text-[13px] font-medium text-[#E3AE48] hover:bg-[#D69E36]/18 disabled:opacity-45 transition-colors tabular-nums"
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Дошлифовать перевод ({polishTargets.length})</span>
            </button>

            <button
              type="button"
              disabled={isRunningPipeline || retranslateTargets.length === 0}
              onClick={() => onStartChaptersPipeline(retranslateTargets, 'retranslate_full')}
              title="Сохраняет старую версию в RUS_BACKUP_ORIGINAL/ и заново переводит выбранные/проблемные главы по полному 5-фазному циклу"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#F2EFE9]/[0.12] bg-[#101014] px-3 py-1.5 text-[13px] font-medium text-[#B8B4AC] hover:border-[#F07587]/50 hover:text-[#FDA4AF] disabled:opacity-45 transition-colors tabular-nums"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Переделать с нуля ({retranslateTargets.length})</span>
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
