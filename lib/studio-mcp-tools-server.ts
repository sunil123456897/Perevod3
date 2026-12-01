/**
 * Server-only Studio MCP Tool Handlers (8 deterministic tools).
 *
 * Used by `scripts/studio-mcp-server.ts` (stdio JSON-RPC 2.0) so unmodified
 * Google Antigravity (`agy -p` / Dynamic Workflows `/run-workflow`) runs its own
 * official agentic loop against our SQLite database, ENG/RUS folders, QA linter,
 * PROSE_GATE, and 5-invariant blind-stylist rollback guard (100% Clause 6 compliant).
 */

import {
  computeParagraphHashAnchor,
  filterGlossaryForChapter,
  runAdditionBySubtractionScout,
  runQaLinter,
  splitChapterParagraphs,
  updateHeroStateLedgerFromChapter,
} from './qa-linter.ts';
import {
  buildCharacterVoicePromptBlock,
  buildSocialRegisterPromptBlock,
} from './canon-glossary-vault.ts';
import {
  buildDelTAContextPacket,
  verifyProseQualityGate,
} from './delta-diting.ts';
import {
  annotateSceneDialogueAndZeroPronouns,
  classifyScenePacingMode,
} from './scene-analysis.ts';
import {
  normalizeKoreanOneLineParagraphs,
  parseRubyAndGikunMarkup,
} from './ruby-korean-parser.ts';
import {
  verifyAndRepairChapterAsync,
  verifyAndRollbackStylistPass,
} from './chapter-verifier-server.ts';
import {
  appendChapterVersionSnapshot,
  applyAutoCanonPolicy,
  auditTranslatedChapters,
  backupRusBeforeRewrite,
  resolveNovelFolderLayout,
  syncNovelWithFolders,
  writeQuarantinedChapterToFolder,
  writeVerifiedChapterToFolders,
} from './folder-sync-server.ts';
import {
  getStudioSqliteDb,
  type StudioSqliteDatabase,
} from './sqlite-db-server.ts';
import type {
  GlossaryCategory,
  GrammaticalGender,
  NovelFolderBinding,
  SocialRegisterEdge,
} from './pipeline-types.ts';
import type { ChapterRecord, NovelProject } from './seed-data.ts';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const STUDIO_MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'studio_sync_eng_folder',
    description:
      'Synchronizes ENG/ and RUS/ folders for a novel into SQLite (Pass 0 normalization, SHA-256 deduplication, backup to RUS_BACKUP_ORIGINAL/) and returns pendingChapterIds.',
    inputSchema: {
      type: 'object',
      properties: {
        novelId: { type: 'string', description: 'Novel ID / slug in SQLite.' },
        engDir: { type: 'string', description: 'Optional override path to ENG/ folder.' },
        rusDir: { type: 'string', description: 'Optional override path to RUS/ folder.' },
      },
      required: ['novelId'],
    },
  },
  {
    name: 'studio_audit_translated_chapters',
    description:
      'Audits already-translated (including externally imported) chapters using 20 deterministic QA rules + 12-invariant PROSE_GATE without mutating files. Splits defects into glossary/gender issues vs. translation quality issues.',
    inputSchema: {
      type: 'object',
      properties: {
        novelId: { type: 'string' },
        targetChapterIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['novelId'],
    },
  },
  {
    name: 'studio_get_arc_scout_bundle',
    description:
      'Runs deterministic Addition-by-Subtraction scout across a batch of chapters to return candidate new terms/names before parallel translation starts (Arc Pre-Scout).',
    inputSchema: {
      type: 'object',
      properties: {
        novelId: { type: 'string' },
        chapterIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['novelId', 'chapterIds'],
    },
  },
  {
    name: 'studio_commit_glossary_terms',
    description:
      'Applies Auto-Canon policy: commits high-confidence terms (>= 0.85, with M/F gender for characters) into SQLite glossary immediately, and logs borderline terms to glossary_review.md without blocking.',
    inputSchema: {
      type: 'object',
      properties: {
        novelId: { type: 'string' },
        chapterNumber: { type: 'number' },
        confidenceThreshold: { type: 'number' },
        terms: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              eng: { type: 'string' },
              rus_suggested: { type: 'string' },
              category: { type: 'string' },
              gender: { type: 'string' },
              context_snippet: { type: 'string' },
              confidence: { type: 'number' },
            },
            required: ['eng', 'rus_suggested', 'category'],
          },
        },
      },
      required: ['novelId', 'chapterNumber', 'terms'],
    },
  },
  {
    name: 'studio_get_chapter_packet',
    description:
      'Returns the complete Pass 0 translation/repair packet for a chapter: anchored ENG paragraphs ([hash|#pN]), optional existing RUS draft, chapter-scoped glossary slice, character voice cards, DelTA memory, HeroStateLedger, and scene pacing.',
    inputSchema: {
      type: 'object',
      properties: {
        novelId: { type: 'string' },
        chapterId: { type: 'string' },
        includeExistingRus: { type: 'boolean' },
      },
      required: ['novelId', 'chapterId'],
    },
  },
  {
    name: 'studio_apply_mechanical_gate',
    description:
      'Runs the 20-rule deterministic QA linter and 12-invariant PROSE_GATE against a Russian draft candidate, returning exact flawed paragraph indices (#pN) and issue diagnostics.',
    inputSchema: {
      type: 'object',
      properties: {
        novelId: { type: 'string' },
        chapterId: { type: 'string' },
        titleRus: { type: 'string' },
        rusText: { type: 'string' },
      },
      required: ['novelId', 'chapterId', 'rusText'],
    },
  },
  {
    name: 'studio_evaluate_stylist_pass',
    description:
      'Evaluates Pass 3 Blind Literary Stylist output against the Pass 2 Russian draft using the 5-invariant paragraph-level G_surf rollback guard (verifyAndRollbackStylistPass).',
    inputSchema: {
      type: 'object',
      properties: {
        novelId: { type: 'string' },
        chapterId: { type: 'string' },
        draftRusText: { type: 'string' },
        styledRusText: { type: 'string' },
      },
      required: ['novelId', 'chapterId', 'draftRusText', 'styledRusText'],
    },
  },
  {
    name: 'studio_commit_verified_chapter',
    description:
      'Runs final deterministic verify & repair, backs up prior RUS to RUS_BACKUP_ORIGINAL/, commits atomically to SQLite (OCC), updates HeroStateLedger, and exports verified TXT to RUS/ + Rulate batch to EXPORT/ (or QUARANTINE/ on QA failure).',
    inputSchema: {
      type: 'object',
      properties: {
        novelId: { type: 'string' },
        chapterId: { type: 'string' },
        titleRus: { type: 'string' },
        rusText: { type: 'string' },
        summary: { type: 'string' },
        summaryEng: { type: 'string' },
        engineUsed: { type: 'string' },
        engDir: { type: 'string' },
        rusDir: { type: 'string' },
        enableNeuralAudit: { type: 'boolean' },
      },
      required: ['novelId', 'chapterId', 'rusText'],
    },
  },
];

function getNovelAndChapter(
  db: StudioSqliteDatabase,
  novelId: string,
  chapterId?: string
): { novel: NovelProject; chapter?: ChapterRecord } {
  const { novels } = db.readAllNovels();
  const novel = novels.find((n) => n.id === novelId);
  if (!novel) {
    throw new Error(`Novel "${novelId}" not found in Studio SQLite database.`);
  }
  if (!chapterId) return { novel };
  const chapter = novel.chapters.find((c) => c.id === chapterId);
  if (!chapter) {
    throw new Error(`Chapter "${chapterId}" not found in novel "${novelId}".`);
  }
  return { novel, chapter };
}

export async function dispatchStudioMcpTool(
  toolName: string,
  rawArgs: Record<string, unknown>,
  options?: {
    db?: StudioSqliteDatabase;
    baseDataDir?: string;
  }
): Promise<Record<string, unknown>> {
  const db = options?.db ?? getStudioSqliteDb();
  const args = rawArgs || {};

  if (toolName === 'studio_sync_eng_folder') {
    const novelId = String(args.novelId || '').trim();
    const override: Partial<NovelFolderBinding> = {};
    if (typeof args.engDir === 'string' && args.engDir.trim()) override.engDir = args.engDir.trim();
    if (typeof args.rusDir === 'string' && args.rusDir.trim()) override.rusDir = args.rusDir.trim();

    const syncRes = await syncNovelWithFolders(db, novelId, override, {
      baseDataDir: options?.baseDataDir,
    });
    return {
      ok: true,
      novelId: syncRes.novel.id,
      engDir: syncRes.layout.engDir,
      rusDir: syncRes.layout.rusDir,
      importedNewCount: syncRes.importedNewCount,
      updatedFromEngCount: syncRes.updatedFromEngCount,
      attachedExternalRusCount: syncRes.attachedExternalRusCount,
      skippedUnchangedCount: syncRes.skippedUnchangedCount,
      totalChapters: syncRes.novel.chapters.length,
      pendingChapterIds: syncRes.pendingChapterIds,
    };
  }

  if (toolName === 'studio_audit_translated_chapters') {
    const novelId = String(args.novelId || '').trim();
    const targetChapterIds = Array.isArray(args.targetChapterIds)
      ? args.targetChapterIds.map((x) => String(x))
      : undefined;
    const { novel } = getNovelAndChapter(db, novelId);
    const audit = auditTranslatedChapters(novel, targetChapterIds);
    return { ok: true, audit };
  }

  if (toolName === 'studio_get_arc_scout_bundle') {
    const novelId = String(args.novelId || '').trim();
    const chapterIds = Array.isArray(args.chapterIds)
      ? args.chapterIds.map((x) => String(x))
      : [];
    const { novel } = getNovelAndChapter(db, novelId);
    const idSet = new Set(chapterIds);
    const targets = novel.chapters
      .filter((c) => idSet.size === 0 || idSet.has(c.id))
      .sort((a, b) => a.number - b.number);

    const seenEng = new Set<string>();
    const candidates: Array<{
      eng: string;
      category: GlossaryCategory;
      gender: GrammaticalGender;
      chapterNumber: number;
      context_snippet: string;
      confidence: number;
    }> = [];

    for (const ch of targets) {
      const abs = runAdditionBySubtractionScout(
        ch.engText || '',
        ch.number,
        novel.glossary,
        novel.scoutedTerms || []
      );
      for (const dt of abs.finalTerms) {
        const key = dt.eng.toLowerCase();
        if (seenEng.has(key)) continue;
        seenEng.add(key);
        candidates.push({
          eng: dt.eng,
          category: dt.category,
          gender: dt.gender || 'UNKNOWN',
          chapterNumber: ch.number,
          context_snippet: dt.context_snippet || '',
          confidence: dt.confidence || 0.75,
        });
      }
    }

    return {
      ok: true,
      novelId: novel.id,
      genrePreset: novel.genrePreset,
      proseTone: novel.proseTone,
      chaptersScanned: targets.length,
      existingGlossarySize: Object.values(novel.glossary).reduce(
        (acc, map) => acc + Object.keys(map || {}).length,
        0
      ),
      candidates: candidates.slice(0, 80),
    };
  }

  if (toolName === 'studio_commit_glossary_terms') {
    const novelId = String(args.novelId || '').trim();
    const chapterNumber = Number(args.chapterNumber || 1);
    const confidenceThreshold =
      typeof args.confidenceThreshold === 'number' ? args.confidenceThreshold : 0.85;
    const rawTerms = Array.isArray(args.terms) ? args.terms : [];
    const candidates = rawTerms
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        eng: String(item.eng || '').trim(),
        rus_suggested: String(item.rus_suggested || '').trim(),
        category: (String(item.category || 'system_and_terms') as GlossaryCategory),
        gender: (item.gender ? String(item.gender) : 'UNKNOWN') as GrammaticalGender,
        context_snippet: typeof item.context_snippet === 'string' ? item.context_snippet : '',
        confidence: typeof item.confidence === 'number' ? item.confidence : 0.85,
      }))
      .filter((c) => c.eng.length > 0 && c.rus_suggested.length > 0);

    const res = applyAutoCanonPolicy({
      db,
      novelId,
      chapterNumber,
      candidates,
      confidenceThreshold,
      baseDataDir: options?.baseDataDir,
    });
    return {
      ok: true,
      committedCount: res.committedTerms.length,
      reviewCount: res.reviewTerms.length,
      committedTerms: res.committedTerms,
      reviewTerms: res.reviewTerms,
      glossaryReviewPath: res.glossaryReviewPath,
    };
  }

  if (toolName === 'studio_get_chapter_packet') {
    const novelId = String(args.novelId || '').trim();
    const chapterId = String(args.chapterId || '').trim();
    const includeExistingRus = args.includeExistingRus !== false;
    const { novel, chapter } = getNovelAndChapter(db, novelId, chapterId);
    const ch = chapter!;

    const rubyRes = parseRubyAndGikunMarkup(ch.engText || '');
    const rubyNormalized = rubyRes.foundCount > 0 ? rubyRes.parsedText : ch.engText || '';
    const normalizedEng = /[\uAC00-\uD7AF]/.test(rubyNormalized)
      ? normalizeKoreanOneLineParagraphs(rubyNormalized).normalizedText
      : rubyNormalized;
    const engParas = splitChapterParagraphs(normalizedEng);
    const anchoredEngParagraphs = engParas.map((p, idx) => {
      const hash = computeParagraphHashAnchor(p, idx);
      return `[${hash}|#p${idx}] ${p}`;
    });

    const { filteredGlossary } = filterGlossaryForChapter(normalizedEng, novel.glossary);
    const pacingMode = classifyScenePacingMode(normalizedEng);
    const dialogueAnalysis = annotateSceneDialogueAndZeroPronouns(
      normalizedEng,
      filteredGlossary,
      novel.glossaryMeta
    );
    const voicesBlock = buildCharacterVoicePromptBlock(filteredGlossary, novel.glossaryMeta);
    const socialEdges =
      (novel as unknown as { socialEdges?: SocialRegisterEdge[] }).socialEdges || [];
    const socialEdgesBlock = buildSocialRegisterPromptBlock(
      socialEdges,
      Object.values(filteredGlossary.characters || {})
    );

    const sortedAll = [...novel.chapters]
      .filter((c) => c.status !== 'quarantined')
      .sort((a, b) => a.number - b.number);
    const curIdx = sortedAll.findIndex((c) => c.id === ch.id);
    const prevCh = curIdx > 0 ? sortedAll[curIdx - 1] : null;
    const earlierChs = curIdx > 0 ? sortedAll.slice(0, curIdx) : [];
    const deltaPacket = buildDelTAContextPacket(
      normalizedEng,
      prevCh,
      earlierChs,
      filteredGlossary,
      3
    );

    const existingRusLint =
      includeExistingRus && ch.rusText?.trim()
        ? runQaLinter(normalizedEng, ch.rusText, novel.glossary, {
            enabledRuleIds: novel.enabledRuleIds,
            glossaryMeta: novel.glossaryMeta,
          })
        : null;

    return {
      ok: true,
      novelId: novel.id,
      novelTitleRus: novel.rusTitle || novel.name,
      genrePreset: novel.genrePreset,
      proseTone: novel.proseTone,
      styleGuideMd: novel.styleGuideMd,
      heroLedger: novel.heroLedger || null,
      chapterId: ch.id,
      chapterNumber: ch.number,
      titleEng: ch.titleEng,
      existingTitleRus: includeExistingRus ? ch.titleRus || '' : '',
      existingRusText: includeExistingRus ? ch.rusText || '' : '',
      existingRusIssues: existingRusLint ? existingRusLint.issues.slice(0, 30) : [],
      paragraphCount: engParas.length,
      anchoredEngText: anchoredEngParagraphs.join('\n\n'),
      filteredGlossary,
      glossaryMeta: novel.glossaryMeta || {},
      pacingMode,
      voicesBlock,
      socialEdgesBlock,
      sceneDialogueAnnotations: dialogueAnalysis.annotations.slice(0, 20),
      deltaShortTermWindow: deltaPacket.shortTermWindow,
      deltaLongTermMemories: deltaPacket.longTermMemories,
      previousChapterSummaryRus: deltaPacket.bilingualSummary.rus,
    };
  }

  if (toolName === 'studio_apply_mechanical_gate') {
    const novelId = String(args.novelId || '').trim();
    const chapterId = String(args.chapterId || '').trim();
    const rusText = String(args.rusText || '');
    const { novel, chapter } = getNovelAndChapter(db, novelId, chapterId);
    const ch = chapter!;

    const lint = runQaLinter(ch.engText || '', rusText, novel.glossary, {
      enabledRuleIds: novel.enabledRuleIds,
      glossaryMeta: novel.glossaryMeta,
    });
    const gate = verifyProseQualityGate(ch.engText || '', rusText, novel.glossary, {
      glossaryMeta: novel.glossaryMeta,
      enabledRuleIds: novel.enabledRuleIds,
    });

    const flawedParagraphIndices = Array.from(
      new Set(
        lint.issues
          .map((i) => Math.max(0, (i.line || 1) - 1))
          .filter((idx) => Number.isFinite(idx) && idx >= 0)
      )
    ).sort((a, b) => a - b);

    return {
      ok: true,
      passed: lint.passed && gate.passed,
      lintPassed: lint.passed,
      lintScore: lint.score,
      errorCount: lint.errorCount,
      warningCount: lint.warningCount,
      proseGatePassed: gate.passed,
      proseGateScore: gate.overallScore,
      failedGateChecks: gate.failedChecks.map((c) => ({
        id: c.id,
        label: c.label,
        observed: c.observed,
        expected: c.expected,
      })),
      flawedParagraphIndices,
      issues: lint.issues.slice(0, 40),
    };
  }

  if (toolName === 'studio_evaluate_stylist_pass') {
    const novelId = String(args.novelId || '').trim();
    const chapterId = String(args.chapterId || '').trim();
    const draftRusText = String(args.draftRusText || '');
    const styledRusText = String(args.styledRusText || '');
    const { novel } = getNovelAndChapter(db, novelId, chapterId);

    const draftParas = draftRusText
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((p) => p.trim())
      .filter(Boolean);
    const styledParasRaw = styledRusText
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((p) => p.trim())
      .filter(Boolean);

    const styledParagraphs: Array<{ index: number; styledRusText: string }> =
      Array.isArray(args.styledParagraphs)
        ? (args.styledParagraphs as Array<{ index: number; styledRusText: string }>)
        : styledParasRaw
            .slice(0, draftParas.length)
            .map((text, index) => ({ index, styledRusText: text }));

    const rollbackRes = verifyAndRollbackStylistPass({
      verifiedRusText: draftRusText,
      styledParagraphs,
      glossary: novel.glossary,
    });

    return {
      ok: true,
      mergedRusText: rollbackRes.finalRusText,
      acceptedCount: rollbackRes.acceptedParagraphIndices.length,
      rolledBackCount: rollbackRes.rolledBackParagraphs.length,
      rollbackReasons: rollbackRes.rolledBackParagraphs.slice(0, 20),
    };
  }

  if (toolName === 'studio_commit_verified_chapter') {
    const novelId = String(args.novelId || '').trim();
    const chapterId = String(args.chapterId || '').trim();
    const candidateRusText = String(args.rusText || '').trim();
    if (!candidateRusText) {
      return {
        ok: false,
        error: 'rusText не может быть пустым — существующая глава не изменена.',
      };
    }
    const titleRus = String(args.titleRus || '').trim();
    const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
    const summaryEng = typeof args.summaryEng === 'string' ? args.summaryEng.trim() : '';
    const engineUsed =
      typeof args.engineUsed === 'string' && args.engineUsed.trim()
        ? args.engineUsed.trim()
        : 'antigravity-agent-mcp';
    const enableNeuralAudit = args.enableNeuralAudit === true;
    const overrideLayout: Partial<NovelFolderBinding> = {};
    if (typeof args.engDir === 'string' && args.engDir.trim()) overrideLayout.engDir = args.engDir.trim();
    if (typeof args.rusDir === 'string' && args.rusDir.trim()) overrideLayout.rusDir = args.rusDir.trim();

    const { novel, chapter } = getNovelAndChapter(db, novelId, chapterId);
    const ch = chapter!;
    const layout = resolveNovelFolderLayout(novel, overrideLayout, options?.baseDataDir);

    // Protect existing RUS text before overwriting
    if (ch.rusText?.trim()) {
      backupRusBeforeRewrite(layout, ch);
    }

    const verifiedOut = await verifyAndRepairChapterAsync(
      {
        chapterNumber: ch.number,
        titleEng: ch.titleEng,
        titleRus: titleRus || ch.titleRus || `Глава ${ch.number}`,
        engText: ch.engText,
        candidateRusText,
        glossary: novel.glossary,
        glossaryMeta: novel.glossaryMeta,
        enabledRuleIds: novel.enabledRuleIds,
        existingSummaryRus: summary || ch.summary,
        existingSummaryEng: summaryEng || ch.summaryEng,
      },
      { enableNeuralAudit }
    );

    const passedFinalGate = verifiedOut.verified && verifiedOut.afterGateReport.passed;
    const nowDisplay = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const updatedChapter: ChapterRecord = {
      ...ch,
      titleRus: verifiedOut.titleRus || titleRus || `Глава ${ch.number}`,
      rusText: verifiedOut.rusText,
      summary: verifiedOut.summary || summary || ch.summary,
      summaryEng: verifiedOut.summaryEng || summaryEng || ch.summaryEng,
      ditingReport: verifiedOut.ditingReport,
      lastEngineUsed: engineUsed,
      scouted: true,
      translated: true,
      edited: true,
      verified: passedFinalGate,
      status: passedFinalGate ? 'verified' : 'quarantined',
      quarantineReason: passedFinalGate
        ? undefined
        : `Не пройден финальный QA-гейт (errors=${verifiedOut.lintReport.errorCount}, failedChecks=${verifiedOut.afterGateReport.failedChecks.length})`,
      qaSummary: {
        passed: verifiedOut.lintReport.passed,
        score: verifiedOut.lintReport.score,
        errorCount: verifiedOut.lintReport.errorCount,
        warningCount: verifiedOut.lintReport.warningCount,
        fingerprint: `mcp-${Date.now()}`,
        computedAt: new Date().toISOString(),
      },
      wordCountEng: verifiedOut.wordCountEng,
      wordCountRus: verifiedOut.wordCountRus,
      versionHistory: appendChapterVersionSnapshot(ch, `Сохранение до ${engineUsed}`),
      lastUpdated: nowDisplay,
    };

    const patchRes = db.patchChapterAtomic(novel.id, ch.id, () => updatedChapter, {
      syncJsonMirror: 'debounced',
    });

    // Update HeroStateLedger if chapter passed
    if (passedFinalGate && novel.heroLedger) {
      const nextLedger = updateHeroStateLedgerFromChapter(
        novel.heroLedger,
        updatedChapter.number,
        updatedChapter.engText,
        updatedChapter.rusText,
        novel.glossary
      );
      const { novels } = db.readAllNovels();
      const updatedNovels = novels.map((n) =>
        n.id === novel.id ? { ...n, heroLedger: nextLedger } : n
      );
      db.writeAllNovels(updatedNovels, { syncJsonMirror: true });
    }

    const refreshedNovel = db.readAllNovels().novels.find((n) => n.id === novel.id) || novel;
    let outputPath = '';
    let exportFiles: string[] = [];

    if (passedFinalGate) {
      const exported = writeVerifiedChapterToFolders(
        refreshedNovel,
        patchRes.chapter,
        overrideLayout,
        options?.baseDataDir
      );
      outputPath = exported.rusFilePath;
      exportFiles = exported.exportFiles;
    } else {
      const details = [
        ...verifiedOut.lintReport.issues
          .slice(0, 10)
          .map((i) => `[${i.ruleId}] ${i.ruleTitle}: ${i.snippet}`),
        ...verifiedOut.afterGateReport.failedChecks.map(
          (c) => `[PROSE_GATE:${c.id}] ${c.label} (${c.observed} vs ${c.expected})`
        ),
      ];
      const q = writeQuarantinedChapterToFolder(
        refreshedNovel,
        patchRes.chapter,
        updatedChapter.quarantineReason || 'QA gate failed',
        details,
        overrideLayout,
        options?.baseDataDir
      );
      outputPath = q.quarantineFilePath;
    }

    return {
      ok: true,
      status: passedFinalGate ? 'verified' : 'quarantined',
      chapterId: patchRes.chapter.id,
      chapterNumber: patchRes.chapter.number,
      revision: patchRes.revision,
      wordCountRus: patchRes.chapter.wordCountRus,
      lintScore: verifiedOut.lintReport.score,
      proseGateScore: verifiedOut.afterGateReport.overallScore,
      outputPath,
      exportFiles,
      quarantineReason: updatedChapter.quarantineReason || null,
    };
  }

  throw new Error(`Unknown Studio MCP tool: ${toolName}`);
}
