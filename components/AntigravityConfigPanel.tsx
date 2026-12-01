'use client';

import React, { useState } from 'react';
import { Check, Copy, Layers, Sparkles } from 'lucide-react';
import {
  AGY_SUBSCRIPTION_MODEL_CATALOG,
  AGY_STAGE_PRESETS,
} from '@/lib/qa-linter';
import type {
  AgyExecutionMode,
  LlmProviderConfig,
} from '@/lib/pipeline-types';

interface AntigravityConfigPanelProps {
  llmConfig: LlmProviderConfig;
  onChange: React.Dispatch<React.SetStateAction<LlmProviderConfig>>;
  activeNovelId?: string;
  engDir?: string;
  rusDir?: string;
}

const VALID_AGY_IDS = new Set(AGY_SUBSCRIPTION_MODEL_CATALOG.map((m) => m.id));

function pickAgySlot(candidate: string | undefined, fallback: string): string {
  if (candidate && VALID_AGY_IDS.has(candidate)) return candidate;
  return fallback;
}

export function AntigravityConfigPanel({
  llmConfig,
  onChange,
  activeNovelId = 'my-novel',
  engDir,
  rusDir,
}: AntigravityConfigPanelProps) {
  const [copiedCmd, setCopiedCmd] = useState(false);

  const scoutVal = pickAgySlot(llmConfig.scoutModelId, 'gemini-4-hydrogen-low');
  const primaryVal = pickAgySlot(llmConfig.modelId, 'gemini-4-hydrogen-high');
  const criticVal = pickAgySlot(llmConfig.criticModelId, 'gemini-4-neon-high');
  const stylistVal = pickAgySlot(llmConfig.stylistModelId, 'gemini-4-neon-high');
  const repairVal = pickAgySlot(llmConfig.repairModelId, 'gemini-4-hydrogen-high');
  const execMode: AgyExecutionMode =
    llmConfig.agyExecutionMode === 'sequential_agent'
      ? 'sequential_agent'
      : 'workflow_parallel';
  const windowSize = Math.max(
    1,
    Math.min(5, Math.round(llmConfig.workflowWindowSize || 3))
  );

  const activePresetId = AGY_STAGE_PRESETS.find(
    (p) =>
      p.scoutModelId === scoutVal &&
      p.modelId === primaryVal &&
      p.criticModelId === criticVal &&
      p.stylistModelId === stylistVal &&
      p.repairModelId === repairVal
  )?.id;

  const workflowCommand = (() => {
    const payload: Record<string, unknown> = {
      novel: activeNovelId,
      job_mode: 'full_5_phase',
      window_size: windowSize,
      execution_mode: execMode,
      stage_models: {
        pass0_scout: scoutVal,
        pass1_draft: primaryVal,
        pass2_critic: criticVal,
        pass3_stylist: stylistVal,
        self_repair: repairVal,
      },
    };
    if (engDir?.trim()) payload.eng_dir = engDir.trim();
    if (rusDir?.trim()) payload.rus_dir = rusDir.trim();
    return `/run-workflow Run scripts/workflows/translate_novel_workflow.py with args ${JSON.stringify(payload)}`;
  })();

  const handleCopyWorkflowCmd = async () => {
    try {
      await navigator.clipboard.writeText(workflowCommand);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const applyPreset = (presetId: string) => {
    const preset = AGY_STAGE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    onChange((prev) => ({
      ...prev,
      provider: 'antigravity_agent',
      scoutModelId: preset.scoutModelId,
      modelId: preset.modelId,
      criticModelId: preset.criticModelId,
      stylistModelId: preset.stylistModelId,
      repairModelId: preset.repairModelId,
      agyExecutionMode: prev.agyExecutionMode || 'workflow_parallel',
      workflowWindowSize: prev.workflowWindowSize || 3,
    }));
  };

  const updateStage = (
    field: 'scoutModelId' | 'modelId' | 'criticModelId' | 'stylistModelId' | 'repairModelId',
    value: string
  ) => {
    onChange((prev) => ({
      ...prev,
      provider: 'antigravity_agent',
      [field]: value,
    }));
  };

  const stageRows: Array<{
    id: string;
    field: 'scoutModelId' | 'modelId' | 'criticModelId' | 'stylistModelId' | 'repairModelId';
    label: string;
    sublabel: string;
    value: string;
    accentClass: string;
  }> = [
    {
      id: 'agy-stage-scout',
      field: 'scoutModelId',
      label: 'Pass 0 · Пре-скаут терминов',
      sublabel: 'Извлечение имён, титулов и родов до перевода',
      value: scoutVal,
      accentClass: 'text-[#B8B4AC]',
    },
    {
      id: 'agy-stage-primary',
      field: 'modelId',
      label: 'Pass 1 · Черновой перевод',
      sublabel: 'Основная точность 1:1, числа, рамки и глоссарий',
      value: primaryVal,
      accentClass: 'text-[#E3AE48]',
    },
    {
      id: 'agy-stage-critic',
      field: 'criticModelId',
      label: 'Pass 2 · Билингвальный хирург',
      sublabel: 'Сверка с оригиналом, ловля сдвигов рода и пропусков',
      value: criticVal,
      accentClass: 'text-[#6EE7B7]',
    },
    {
      id: 'agy-stage-stylist',
      field: 'stylistModelId',
      label: 'Pass 3 · Слепой стилист (Source Firewall)',
      sublabel: 'Нативный субагент blind-stylist по 6 законам Норы Галь',
      value: stylistVal,
      accentClass: 'text-[#F2EFE9]',
    },
    {
      id: 'agy-stage-repair',
      field: 'repairModelId',
      label: 'Self-Repair · Точечный ремонт #pN',
      sublabel: 'Исправление отдельных абзацев после QA-линтера',
      value: repairVal,
      accentClass: 'text-[#6EE7B7]',
    },
  ];

  const geminiModels = AGY_SUBSCRIPTION_MODEL_CATALOG.filter((m) => m.family === 'Gemini 4');
  const optionalClaudeModels = AGY_SUBSCRIPTION_MODEL_CATALOG.filter((m) => m.family !== 'Gemini 4');

  return (
    <section
      aria-label="Настройка подписки Google Antigravity по стадиям"
      className="space-y-5"
    >
      {/* 1-click Presets */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-[#F2EFE9] inline-flex items-center gap-1.5">
            <Sparkles className="h-3.5 w-3.5 text-[#D69E36]" aria-hidden="true" />
            <span>Готовые пресеты подписки Antigravity (декабрь 2026)</span>
          </h3>
          <span className="text-[12px] text-[#6EE7B7]">
            100% по ToS от 1 дек. 2026 · MCP + Dynamic Workflows
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          {AGY_STAGE_PRESETS.map((preset) => {
            const isSelected = activePresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => applyPreset(preset.id)}
                className={`rounded-xl border p-3 text-left transition-colors ${
                  isSelected
                    ? 'border-[#D69E36] bg-[#D69E36]/12'
                    : 'border-[#F2EFE9]/[0.09] bg-[#101014] hover:border-[#F2EFE9]/[0.22]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-semibold text-[#F2EFE9] leading-snug">
                    {preset.title}
                  </span>
                </div>
                <div className="mt-1 text-[11px] font-medium text-[#E3AE48]">
                  {preset.badge}
                </div>
                <p className="mt-1.5 text-[12px] text-[#8E8A82] leading-relaxed">
                  {preset.descriptionRus}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Per-stage Model Pickers */}
      <div className="space-y-2.5 pt-4 border-t border-[#F2EFE9]/[0.08]">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-[#F2EFE9]">
            Модель для каждой стадии перевода
          </h3>
          <span className="text-[12px] text-[#8E8A82]">
            По умолчанию: чистый Gemini 4 (Hydrogen → Neon)
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {stageRows.map((row) => (
            <div
              key={row.id}
              className="rounded-lg border border-[#F2EFE9]/[0.08] bg-[#101014] p-3 space-y-1.5"
            >
              <label
                htmlFor={row.id}
                className="block text-[13px] font-medium text-[#F2EFE9]"
              >
                {row.label}
              </label>
              <p className="text-[12px] text-[#8E8A82]">{row.sublabel}</p>
              <select
                id={row.id}
                value={row.value}
                onChange={(e) => updateStage(row.field, e.target.value)}
                className={`w-full rounded-lg border border-[#F2EFE9]/[0.12] bg-[#141418] px-2.5 py-1.5 text-[13px] font-medium focus:border-[#D69E36] focus:outline-none ${row.accentClass}`}
              >
                <optgroup label="Gemini 4 (Рекомендуется)">
                  {geminiModels.map((m) => (
                    <option key={m.id} value={m.id} className="bg-[#141418] text-[#F2EFE9]">
                      {m.title} · {m.planTier}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Claude (Опционально · отдельный пул квот)">
                  {optionalClaudeModels.map((m) => (
                    <option key={m.id} value={m.id} className="bg-[#141418] text-[#F2EFE9]">
                      {m.title} · {m.planTier}
                    </option>
                  ))}
                </optgroup>
              </select>
            </div>
          ))}
        </div>
      </div>

      {/* Execution Strategy: Dynamic Workflow vs Sequential Agent */}
      <div className="space-y-3 pt-4 border-t border-[#F2EFE9]/[0.08]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-semibold text-[#F2EFE9] inline-flex items-center gap-1.5">
            <Layers className="h-3.5 w-3.5 text-[#D69E36]" aria-hidden="true" />
            <span>Режим запуска в Antigravity</span>
          </span>
          <button
            type="button"
            onClick={handleCopyWorkflowCmd}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#F2EFE9]/[0.12] bg-[#101014] px-2.5 py-1 text-[12px] font-medium text-[#E3AE48] hover:border-[#D69E36]/60 transition-colors"
          >
            {copiedCmd ? (
              <>
                <Check className="h-3.5 w-3.5 text-[#6EE7B7]" aria-hidden="true" />
                <span>Команда скопирована</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Скопировать /run-workflow</span>
              </>
            )}
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() =>
              onChange((prev) => ({
                ...prev,
                provider: 'antigravity_agent',
                agyExecutionMode: 'workflow_parallel',
                workflowWindowSize: prev.workflowWindowSize || 3,
              }))
            }
            className={`rounded-xl border p-3 text-left transition-colors ${
              execMode === 'workflow_parallel'
                ? 'border-[#D69E36] bg-[#D69E36]/10'
                : 'border-[#F2EFE9]/[0.08] bg-[#101014] hover:border-[#F2EFE9]/[0.2]'
            }`}
          >
            <div className="text-[13px] font-semibold text-[#F2EFE9]">
              Dynamic Workflow (окнами по {windowSize} гл.)
            </div>
            <p className="mt-1 text-[12px] text-[#8E8A82] leading-relaxed">
              Сначала Arc Pre-Scout фиксирует единый глоссарий, затем окна глав переводятся параллельно с субагентом blind-stylist.
            </p>
          </button>

          <button
            type="button"
            onClick={() =>
              onChange((prev) => ({
                ...prev,
                provider: 'antigravity_agent',
                agyExecutionMode: 'sequential_agent',
              }))
            }
            className={`rounded-xl border p-3 text-left transition-colors ${
              execMode === 'sequential_agent'
                ? 'border-[#D69E36] bg-[#D69E36]/10'
                : 'border-[#F2EFE9]/[0.08] bg-[#101014] hover:border-[#F2EFE9]/[0.2]'
            }`}
          >
            <div className="text-[13px] font-semibold text-[#F2EFE9]">
              Последовательный агент (по 1 главе)
            </div>
            <p className="mt-1 text-[12px] text-[#8E8A82] leading-relaxed">
              Максимальная связность DelTA-памяти от главы к главе и щадящий расход 5-часовой квоты.
            </p>
          </button>
        </div>

        {execMode === 'workflow_parallel' && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#F2EFE9]/[0.07] bg-[#101014] px-3.5 py-2.5">
            <label htmlFor="agy-window-size" className="text-[12px] text-[#B8B4AC]">
              Размер параллельного окна в Dynamic Workflow (рекомендуется 3):
            </label>
            <select
              id="agy-window-size"
              value={windowSize}
              onChange={(e) =>
                onChange((prev) => ({
                  ...prev,
                  provider: 'antigravity_agent',
                  workflowWindowSize: Number(e.target.value),
                }))
              }
              className="rounded-lg border border-[#F2EFE9]/[0.12] bg-[#141418] px-2.5 py-1 text-[13px] font-semibold text-[#E3AE48] tabular-nums focus:border-[#D69E36] focus:outline-none"
            >
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n} className="bg-[#141418] text-[#F2EFE9]">
                  {n} {n === 1 ? 'глава' : n <= 4 ? 'главы' : 'глав'}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
    </section>
  );
}
