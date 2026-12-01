/**
 * Server-only ENG/ <-> RUS/ Folder Sync, External Translation Audit,
 * Auto-Canon Policy (>= 0.85 SQLite / < 0.85 glossary_review.md),
 * Immutable RUS_BACKUP_ORIGINAL Protection, Quarantine & Rulate Export.
 *
 * Compatible with both canonical `data/novels/<slug>/{ENG,RUS,EXPORT,QUARANTINE}`
 * and legacy `perevod2` paired folders (`<Novel>_ENG` / `<Novel>_RUS`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  buildRulateExportPackages,
  computeChapterQaSummary,
  filterScoutedTermsWithAgentS,
  runAdditionBySubtractionScout,
  runQaLinter,
  splitChapterParagraphs,
} from './qa-linter.ts';
import { verifyProseQualityGate } from './delta-diting.ts';
import {
  parseEpubArchiveToChaptersAsync,
  sanitizeRawChapterText,
} from './epub-archive.ts';
import {
  normalizeKoreanOneLineParagraphs,
  parseRubyAndGikunMarkup,
} from './ruby-korean-parser.ts';
import type {
  CanonicalGlossary,
  ExternalTranslationAuditSummary,
  ExternalTranslationChapterAudit,
  GlossaryCategory,
  GlossaryTermMeta,
  GrammaticalGender,
  NovelFolderBinding,
  ScoutedTerm,
} from './pipeline-types.ts';
import type { ChapterRecord, ChapterVersionSnapshot, NovelProject } from './seed-data.ts';
import type { StudioSqliteDatabase } from './sqlite-db-server.ts';

export interface ResolvedNovelFolderLayout {
  rootDir: string;
  engDir: string;
  rusDir: string;
  backupDir: string;
  exportDir: string;
  quarantineDir: string;
  glossaryReviewPath: string;
  syncStatePath: string;
}

export interface FolderChapterFileEntry {
  chapterNumber: number;
  subPart?: string;
  fileName: string;
  filePath: string;
  title: string;
  body: string;
  sha256: string;
}

export interface NovelFolderStatusReport {
  novelId: string;
  novelTitle: string;
  layout: ResolvedNovelFolderLayout;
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

export interface AgyCliAvailability {
  available: boolean;
  version: string | null;
  binary: string;
}

export interface AutoCanonCommitResult {
  committedTerms: Array<{
    eng: string;
    rus: string;
    category: GlossaryCategory;
    gender?: GrammaticalGender;
    confidence: number;
  }>;
  reviewTerms: Array<{
    eng: string;
    rus_suggested: string;
    category: GlossaryCategory;
    gender?: GrammaticalGender;
    confidence: number;
    reason: string;
    context_snippet?: string;
  }>;
  glossaryReviewPath: string | null;
}

interface FolderSyncStateFile {
  version: 1;
  updatedAt: string;
  engHashesByChapterKey: Record<string, string>;
}

const TEXT_EXTENSIONS = new Set(['.txt', '.md']);
const CHAPTER_KEY_PREFIX = 'ch-';

function sanitizeSlug(raw: string): string {
  const cleaned = (raw || 'novel')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'novel';
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex');
}

function countWords(text: string): number {
  const trimmed = (text || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

function atomicWriteFileSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export function resolveNovelFolderLayout(
  novel: Pick<NovelProject, 'id' | 'folderBinding'>,
  override?: Partial<NovelFolderBinding>,
  baseDataDir: string = path.resolve(process.cwd(), 'data', 'novels')
): ResolvedNovelFolderLayout {
  const slug = sanitizeSlug(novel.id);
  const defaultRoot = path.resolve(baseDataDir, slug);

  const engDirRaw = (override?.engDir ?? novel.folderBinding?.engDir ?? '').trim();
  const rusDirRaw = (override?.rusDir ?? novel.folderBinding?.rusDir ?? '').trim();
  const exportDirRaw = (override?.exportDir ?? novel.folderBinding?.exportDir ?? '').trim();
  const quarantineDirRaw = (
    override?.quarantineDir ?? novel.folderBinding?.quarantineDir ?? ''
  ).trim();
  const backupDirRaw = (override?.backupDir ?? novel.folderBinding?.backupDir ?? '').trim();

  const engDir = engDirRaw ? path.resolve(engDirRaw) : path.join(defaultRoot, 'ENG');
  const rusDir = rusDirRaw ? path.resolve(rusDirRaw) : path.join(defaultRoot, 'RUS');
  const sharedParent =
    rusDirRaw && path.basename(rusDir).toUpperCase() === 'RUS'
      ? path.dirname(rusDir)
      : rusDirRaw
        ? path.dirname(rusDir)
        : defaultRoot;

  const backupDir = backupDirRaw
    ? path.resolve(backupDirRaw)
    : path.join(sharedParent, 'RUS_BACKUP_ORIGINAL');
  const exportDir = exportDirRaw
    ? path.resolve(exportDirRaw)
    : path.join(sharedParent, 'EXPORT');
  const quarantineDir = quarantineDirRaw
    ? path.resolve(quarantineDirRaw)
    : path.join(sharedParent, 'QUARANTINE');

  return {
    rootDir: sharedParent,
    engDir,
    rusDir,
    backupDir,
    exportDir,
    quarantineDir,
    glossaryReviewPath: path.join(sharedParent, 'glossary_review.md'),
    syncStatePath: path.join(sharedParent, '.studio-folder-state.json'),
  };
}

export function parseChapterMetadataFromFilenameAndContent(
  fileName: string,
  rawContent: string,
  fallbackIndex: number
): { chapterNumber: number; subPart?: string; title: string; body: string } {
  const normalized = (rawContent || '')
    .replace(/^\uFEFF/, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  const baseName = path.basename(fileName, path.extname(fileName)).trim();

  // Extract chapter number and optional split subPart (e.g. ch-7-1, Chapter 12.2, 0012 - Title)
  let chapterNumber = fallbackIndex;
  let subPart: string | undefined;

  const splitMatch =
    baseName.match(/(?:chapter|ch|глава|гл)[_\s.-]*(\d+)[._-](\d+)/i) ||
    baseName.match(/^(\d+)[._-](\d+)(?:\b|[\s_-])/);
  if (splitMatch) {
    chapterNumber = Number(splitMatch[1]);
    subPart = `${Number(splitMatch[1])}.${Number(splitMatch[2])}`;
  } else {
    const numMatch =
      baseName.match(/(?:chapter|ch|глава|гл)[_\s.-]*(\d+)/i) ||
      baseName.match(/^0*(\d+)(?:\b|[\s_.-])/);
    if (numMatch) {
      chapterNumber = Number(numMatch[1]);
    }
  }

  const lines = normalized.split('\n');
  const firstLine = (lines[0] || '').trim();
  const hasExplicitHeader =
    /^(?:#\s*)?(?:chapter|ch\.?|глава|гл\.?)\s+\d+/i.test(firstLine) &&
    firstLine.length <= 180;

  let title = '';
  let body = normalized;
  if (hasExplicitHeader) {
    title = firstLine.replace(/^#\s*/, '').trim();
    body = lines.slice(1).join('\n').trim();
    const headerNumMatch = title.match(/(?:chapter|ch\.?|глава|гл\.?)\s+(\d+)/i);
    if (headerNumMatch && chapterNumber === fallbackIndex) {
      chapterNumber = Number(headerNumMatch[1]);
    }
  } else {
    const cleanedFileTitle = baseName
      .replace(/^0*\d+[\s._-]*/, '')
      .replace(/_/g, ' ')
      .trim();
    title = cleanedFileTitle
      ? `Chapter ${chapterNumber}: ${cleanedFileTitle}`
      : `Chapter ${chapterNumber}`;
  }

  return {
    chapterNumber: Number.isFinite(chapterNumber) && chapterNumber > 0 ? chapterNumber : fallbackIndex,
    subPart,
    title,
    body,
  };
}

function makeChapterKey(chapterNumber: number, subPart?: string): string {
  return subPart ? `${chapterNumber}:${subPart}` : `${chapterNumber}`;
}

function makeChapterId(chapterNumber: number, subPart?: string): string {
  if (subPart) {
    return `${CHAPTER_KEY_PREFIX}${subPart.replace(/\./g, '-')}`;
  }
  return `${CHAPTER_KEY_PREFIX}${chapterNumber}`;
}

export async function readChaptersFromFolder(
  dirPath: string,
  options?: { applyPass0SourceNormalization?: boolean }
): Promise<FolderChapterFileEntry[]> {
  if (!fs.existsSync(dirPath)) return [];
  const entries = fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

  const out: FolderChapterFileEntry[] = [];
  let seq = 1;

  for (const name of entries) {
    const ext = path.extname(name).toLowerCase();
    const fullPath = path.join(dirPath, name);

    if (ext === '.epub') {
      try {
        const rawBytes = new Uint8Array(fs.readFileSync(fullPath));
        const parsed = await parseEpubArchiveToChaptersAsync(rawBytes);
        for (const epubCh of parsed.chapters) {
          let body = sanitizeRawChapterText(epubCh.engText || '').cleanedText;
          if (options?.applyPass0SourceNormalization) {
            const ruby = parseRubyAndGikunMarkup(body);
            if (ruby.foundCount > 0) body = ruby.parsedText;
            if (/[\uAC00-\uD7AF]/.test(body)) {
              body = normalizeKoreanOneLineParagraphs(body).normalizedText;
            }
          }
          const chNum = epubCh.number || seq;
          out.push({
            chapterNumber: chNum,
            fileName: `${name}#ch-${chNum}`,
            filePath: fullPath,
            title: epubCh.titleEng || `Chapter ${chNum}`,
            body,
            sha256: sha256Text(`${epubCh.titleEng || ''}\n${body}`),
          });
          seq++;
        }
      } catch {
        // Skip malformed EPUB gracefully
      }
      continue;
    }

    if (!TEXT_EXTENSIONS.has(ext)) continue;

    const rawText = fs.readFileSync(fullPath, 'utf-8');
    const parsed = parseChapterMetadataFromFilenameAndContent(name, rawText, seq);
    let body = sanitizeRawChapterText(parsed.body).cleanedText.trim();
    if (!body) continue;
    if (options?.applyPass0SourceNormalization) {
      const ruby = parseRubyAndGikunMarkup(body);
      if (ruby.foundCount > 0) body = ruby.parsedText;
      if (/[\uAC00-\uD7AF]/.test(body)) {
        body = normalizeKoreanOneLineParagraphs(body).normalizedText;
      }
    }

    out.push({
      chapterNumber: parsed.chapterNumber,
      subPart: parsed.subPart,
      fileName: name,
      filePath: fullPath,
      title: parsed.title,
      body,
      sha256: sha256Text(`${parsed.title}\n${body}`),
    });
    seq++;
  }

  return out.sort((a, b) => {
    if (a.chapterNumber !== b.chapterNumber) return a.chapterNumber - b.chapterNumber;
    return (a.subPart || '').localeCompare(b.subPart || '', undefined, { numeric: true });
  });
}

function readSyncState(syncStatePath: string): FolderSyncStateFile {
  try {
    if (fs.existsSync(syncStatePath)) {
      const parsed = JSON.parse(fs.readFileSync(syncStatePath, 'utf-8')) as Partial<FolderSyncStateFile>;
      if (parsed && typeof parsed.engHashesByChapterKey === 'object' && parsed.engHashesByChapterKey) {
        return {
          version: 1,
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
          engHashesByChapterKey: parsed.engHashesByChapterKey,
        };
      }
    }
  } catch {
    // Ignore corrupted state file and rebuild
  }
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    engHashesByChapterKey: {},
  };
}

function countGlossaryReviewRows(reviewPath: string): number {
  if (!fs.existsSync(reviewPath)) return 0;
  try {
    const raw = fs.readFileSync(reviewPath, 'utf-8');
    return raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith('| ') && !line.startsWith('| Глава') && !line.startsWith('| ---'))
      .length;
  } catch {
    return 0;
  }
}

export function checkAgyCliAvailability(): AgyCliAvailability {
  try {
    const res = spawnSync('agy', ['--version'], {
      encoding: 'utf-8',
      timeout: 3500,
      windowsHide: true,
    });
    if (res.status === 0) {
      const ver = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || 'installed';
      return { available: true, version: ver, binary: 'agy' };
    }
  } catch {
    // agy not on PATH
  }
  return { available: false, version: null, binary: 'agy' };
}

export async function inspectNovelFolderStatus(
  novel: NovelProject,
  override?: Partial<NovelFolderBinding>,
  baseDataDir?: string
): Promise<NovelFolderStatusReport> {
  const layout = resolveNovelFolderLayout(novel, override, baseDataDir);
  const engDirExists = fs.existsSync(layout.engDir);
  const rusDirExists = fs.existsSync(layout.rusDir);

  const engEntries = engDirExists ? await readChaptersFromFolder(layout.engDir) : [];
  const rusEntries = rusDirExists ? await readChaptersFromFolder(layout.rusDir) : [];

  const dbByKey = new Map<string, ChapterRecord>();
  for (const ch of novel.chapters) {
    dbByKey.set(makeChapterKey(ch.number, ch.subPart), ch);
  }

  let newInEngCount = 0;
  let modifiedInEngCount = 0;
  for (const eng of engEntries) {
    const key = makeChapterKey(eng.chapterNumber, eng.subPart);
    const existing = dbByKey.get(key);
    if (!existing) {
      newInEngCount++;
    } else if (existing.sourceSha256 && existing.sourceSha256 !== eng.sha256) {
      modifiedInEngCount++;
    }
  }

  const engKeys = new Set(engEntries.map((e) => makeChapterKey(e.chapterNumber, e.subPart)));
  let externalRusOnlyCount = 0;
  for (const rus of rusEntries) {
    const key = makeChapterKey(rus.chapterNumber, rus.subPart);
    if (!engKeys.has(key) && !dbByKey.has(key)) {
      externalRusOnlyCount++;
    }
  }

  const quarantineFileCount = fs.existsSync(layout.quarantineDir)
    ? fs
        .readdirSync(layout.quarantineDir)
        .filter((f) => f.endsWith('.txt') || f.endsWith('.md')).length
    : 0;

  let verifiedCount = 0;
  let translatedCount = 0;
  let pendingCount = 0;
  let quarantinedCount = 0;
  for (const ch of novel.chapters) {
    if (ch.status === 'quarantined') quarantinedCount++;
    else if (ch.verified) {
      verifiedCount++;
      translatedCount++;
    } else if (ch.translated && ch.rusText?.trim()) {
      translatedCount++;
    } else {
      pendingCount++;
    }
  }

  return {
    novelId: novel.id,
    novelTitle: novel.rusTitle || novel.name,
    layout,
    engDirExists,
    rusDirExists,
    engFileCount: engEntries.length,
    rusFileCount: rusEntries.length,
    quarantineFileCount,
    glossaryReviewCount: countGlossaryReviewRows(layout.glossaryReviewPath),
    totalChaptersInDb: novel.chapters.length,
    verifiedCount,
    translatedCount,
    pendingCount,
    quarantinedCount,
    newInEngCount,
    modifiedInEngCount,
    externalRusOnlyCount,
    lastSyncedAt: novel.folderBinding?.lastSyncedAt || null,
  };
}

export function formatRusChapterFilename(chapter: Pick<ChapterRecord, 'number' | 'subPart'>): string {
  const padded = String(chapter.number).padStart(4, '0');
  if (chapter.subPart) {
    return `Chapter_${chapter.subPart.replace(/\./g, '_')}_RUS.txt`;
  }
  return `Chapter_${padded}_RUS.txt`;
}

export function backupRusBeforeRewrite(
  layout: ResolvedNovelFolderLayout,
  chapter: Pick<ChapterRecord, 'number' | 'subPart' | 'titleRus' | 'rusText'>,
  existingRusFilePath?: string
): string | null {
  const existingContent =
    existingRusFilePath && fs.existsSync(existingRusFilePath)
      ? fs.readFileSync(existingRusFilePath, 'utf-8')
      : chapter.rusText?.trim()
        ? `${chapter.titleRus || `Глава ${chapter.number}`}\n\n${chapter.rusText.trim()}\n`
        : '';

  if (!existingContent.trim()) return null;

  fs.mkdirSync(layout.backupDir, { recursive: true });
  const backupFileName = formatRusChapterFilename(chapter);
  const backupPath = path.join(layout.backupDir, backupFileName);
  // Immutable first-backup rule (per SKILL.md): never overwrite original backup once created
  if (!fs.existsSync(backupPath)) {
    atomicWriteFileSync(backupPath, existingContent.replace(/\r\n/g, '\n'));
  }
  return backupPath;
}

export function appendChapterVersionSnapshot(
  chapter: ChapterRecord,
  stageLabel: string
): ChapterVersionSnapshot[] {
  const history = Array.isArray(chapter.versionHistory) ? [...chapter.versionHistory] : [];
  if (!chapter.rusText?.trim()) return history;
  history.push({
    id: `snap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString().slice(0, 16).replace('T', ' '),
    stageLabel,
    titleRus: chapter.titleRus || `Глава ${chapter.number}`,
    rusText: chapter.rusText,
    wordCountRus: countWords(chapter.rusText),
    qaPassed: Boolean(chapter.verified),
    qaErrorCount: chapter.qaSummary?.errorCount ?? 0,
  });
  return history.slice(-15);
}

export async function syncNovelWithFolders(
  db: StudioSqliteDatabase,
  novelId: string,
  override?: Partial<NovelFolderBinding>,
  options?: { baseDataDir?: string }
): Promise<{
  novel: NovelProject;
  layout: ResolvedNovelFolderLayout;
  importedNewCount: number;
  updatedFromEngCount: number;
  attachedExternalRusCount: number;
  skippedUnchangedCount: number;
  pendingChapterIds: string[];
}> {
  const { novels } = db.readAllNovels();
  const novelIdx = novels.findIndex((n) => n.id === novelId);
  if (novelIdx < 0) {
    throw new Error(`Новелла "${novelId}" не найдена в базе данных студии.`);
  }
  const novel = novels[novelIdx];
  const layout = resolveNovelFolderLayout(novel, override, options?.baseDataDir);

  const engEntries = await readChaptersFromFolder(layout.engDir, {
    applyPass0SourceNormalization: true,
  });
  const rusEntries = await readChaptersFromFolder(layout.rusDir, {
    applyPass0SourceNormalization: false,
  });

  const rusByKey = new Map<string, FolderChapterFileEntry>();
  for (const r of rusEntries) {
    rusByKey.set(makeChapterKey(r.chapterNumber, r.subPart), r);
  }

  const state = readSyncState(layout.syncStatePath);
  const existingByKey = new Map<string, ChapterRecord>();
  for (const ch of novel.chapters) {
    existingByKey.set(makeChapterKey(ch.number, ch.subPart), ch);
  }

  let importedNewCount = 0;
  let updatedFromEngCount = 0;
  let attachedExternalRusCount = 0;
  let skippedUnchangedCount = 0;

  const nowDisplay = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const nowIso = new Date().toISOString();

  for (const eng of engEntries) {
    const key = makeChapterKey(eng.chapterNumber, eng.subPart);
    const existing = existingByKey.get(key);
    const rusMatch = rusByKey.get(key);

    if (!existing) {
      const hasExternalRus = Boolean(rusMatch && rusMatch.body.trim().length > 0);
      if (hasExternalRus && rusMatch) {
        attachedExternalRusCount++;
      }
      const newChapter: ChapterRecord = {
        id: makeChapterId(eng.chapterNumber, eng.subPart),
        number: eng.chapterNumber,
        subPart: eng.subPart,
        titleEng: eng.title,
        titleRus: hasExternalRus && rusMatch ? rusMatch.title : '',
        engText: eng.body,
        rusText: hasExternalRus && rusMatch ? rusMatch.body : '',
        sourceFileName: eng.fileName,
        sourceSha256: eng.sha256,
        importedExternally: hasExternalRus,
        status: hasExternalRus ? 'translated' : 'pending',
        scouted: false,
        translated: hasExternalRus,
        edited: false,
        verified: false,
        wordCountEng: countWords(eng.body),
        wordCountRus: hasExternalRus && rusMatch ? countWords(rusMatch.body) : 0,
        lastUpdated: nowDisplay,
        revision: 1,
      };
      if (hasExternalRus) {
        const qa = computeChapterQaSummary(
          newChapter.engText,
          newChapter.rusText,
          novel.glossary,
          {
            enabledRuleIds: novel.enabledRuleIds,
            glossaryMeta: novel.glossaryMeta,
          }
        );
        newChapter.qaSummary = qa;
      }
      existingByKey.set(key, newChapter);
      state.engHashesByChapterKey[key] = eng.sha256;
      importedNewCount++;
      continue;
    }

    const prevHash = existing.sourceSha256 || state.engHashesByChapterKey[key];
    const engChanged = prevHash ? prevHash !== eng.sha256 : existing.engText.trim() !== eng.body.trim();

    if (engChanged) {
      if (existing.rusText?.trim()) {
        backupRusBeforeRewrite(layout, existing, rusMatch?.filePath);
      }
      const updatedChapter: ChapterRecord = {
        ...existing,
        titleEng: eng.title || existing.titleEng,
        engText: eng.body,
        sourceFileName: eng.fileName,
        sourceSha256: eng.sha256,
        wordCountEng: countWords(eng.body),
        verified: false,
        status: existing.rusText?.trim() ? 'translated' : 'pending',
        versionHistory: appendChapterVersionSnapshot(existing, 'Бэкап перед обновлением ENG'),
        lastUpdated: nowDisplay,
        revision: (existing.revision || 1) + 1,
      };
      existingByKey.set(key, updatedChapter);
      state.engHashesByChapterKey[key] = eng.sha256;
      updatedFromEngCount++;
    } else if (!existing.rusText?.trim() && rusMatch && rusMatch.body.trim()) {
      // Attach externally translated RUS file to an existing untranslated chapter
      const qa = computeChapterQaSummary(
        existing.engText,
        rusMatch.body,
        novel.glossary,
        {
          enabledRuleIds: novel.enabledRuleIds,
          glossaryMeta: novel.glossaryMeta,
        }
      );
      existingByKey.set(key, {
        ...existing,
        titleRus: rusMatch.title || existing.titleRus || `Глава ${existing.number}`,
        rusText: rusMatch.body,
        translated: true,
        verified: false,
        importedExternally: true,
        status: 'translated',
        qaSummary: qa,
        wordCountRus: countWords(rusMatch.body),
        sourceSha256: eng.sha256,
        lastUpdated: nowDisplay,
        revision: (existing.revision || 1) + 1,
      });
      state.engHashesByChapterKey[key] = eng.sha256;
      attachedExternalRusCount++;
    } else {
      if (!existing.sourceSha256) {
        existingByKey.set(key, {
          ...existing,
          sourceFileName: existing.sourceFileName || eng.fileName,
          sourceSha256: eng.sha256,
        });
      }
      state.engHashesByChapterKey[key] = eng.sha256;
      skippedUnchangedCount++;
    }
  }

  const mergedChapters = Array.from(existingByKey.values()).sort((a, b) => {
    if (a.number !== b.number) return a.number - b.number;
    return (a.subPart || '').localeCompare(b.subPart || '', undefined, { numeric: true });
  });

  const updatedNovel: NovelProject = {
    ...novel,
    folderBinding: {
      engDir: layout.engDir,
      rusDir: layout.rusDir,
      exportDir: layout.exportDir,
      quarantineDir: layout.quarantineDir,
      backupDir: layout.backupDir,
      lastSyncedAt: nowIso,
    },
    chapters: mergedChapters,
  };

  const nextNovels = novels.map((n, idx) => (idx === novelIdx ? updatedNovel : n));
  db.writeAllNovels(nextNovels, { syncJsonMirror: true });

  if (fs.existsSync(layout.engDir) || fs.existsSync(layout.rusDir)) {
    state.updatedAt = nowIso;
    atomicWriteFileSync(layout.syncStatePath, JSON.stringify(state, null, 2));
  }

  const pendingChapterIds = mergedChapters
    .filter((ch) => !ch.translated || ch.status === 'pending' || ch.status === 'quarantined')
    .map((ch) => ch.id);

  return {
    novel: updatedNovel,
    layout,
    importedNewCount,
    updatedFromEngCount,
    attachedExternalRusCount,
    skippedUnchangedCount,
    pendingChapterIds,
  };
}

const GLOSSARY_RULE_IDS = new Set([
  'GLOSSARY_CANON_VIOLATION',
  'CHARACTER_GENDER_MISMATCH',
  'POLITENESS_REGISTER_SHIFT',
]);

export function auditTranslatedChapters(
  novel: NovelProject,
  targetChapterIds?: string[]
): ExternalTranslationAuditSummary {
  const idFilter =
    Array.isArray(targetChapterIds) && targetChapterIds.length > 0
      ? new Set(targetChapterIds)
      : null;

  const translatedChapters = novel.chapters
    .filter((ch) => Boolean(ch.rusText?.trim()))
    .filter((ch) => !idFilter || idFilter.has(ch.id))
    .sort((a, b) => a.number - b.number);

  const chapterAudits: ExternalTranslationChapterAudit[] = [];
  const glossaryIssueChapterIds: string[] = [];
  const qualityIssueChapterIds: string[] = [];
  const retranslateRecommendedChapterIds: string[] = [];
  const passedChapterIds: string[] = [];

  for (const ch of translatedChapters) {
    const lint = runQaLinter(
      ch.engText || '',
      ch.rusText || '',
      novel.glossary,
      {
        enabledRuleIds: novel.enabledRuleIds,
        glossaryMeta: novel.glossaryMeta,
      }
    );
    const gate = verifyProseQualityGate(ch.engText || '', ch.rusText || '', novel.glossary, {
      glossaryMeta: novel.glossaryMeta,
      enabledRuleIds: novel.enabledRuleIds,
    });
    const absScout = ch.engText?.trim()
      ? runAdditionBySubtractionScout(
          ch.engText,
          ch.number,
          novel.glossary,
          novel.scoutedTerms || []
        )
      : { finalTerms: [] };

    let glossaryIssueCount = 0;
    let genderIssueCount = 0;
    let qualityIssueCount = 0;

    for (const issue of lint.issues) {
      if (issue.ruleId === 'CHARACTER_GENDER_MISMATCH') {
        genderIssueCount++;
        glossaryIssueCount++;
      } else if (GLOSSARY_RULE_IDS.has(issue.ruleId)) {
        glossaryIssueCount++;
      } else {
        qualityIssueCount++;
      }
    }

    const engParaCount = splitChapterParagraphs(ch.engText || '').length;
    const rusParaCount = splitChapterParagraphs(ch.rusText || '').length;
    const severeDrift =
      engParaCount > 0 && Math.abs(engParaCount - rusParaCount) > Math.max(3, Math.round(engParaCount * 0.25));
    const missingGlossaryCandidates = absScout.finalTerms.length;

    const passed = lint.passed && gate.passed && glossaryIssueCount === 0;
    let recommendedAction: ExternalTranslationChapterAudit['recommendedAction'] = 'ok';

    if (!passed) {
      if (severeDrift || lint.score < 55 || gate.overallScore < 55) {
        recommendedAction = 'retranslate_full';
        retranslateRecommendedChapterIds.push(ch.id);
        qualityIssueChapterIds.push(ch.id);
        if (glossaryIssueCount > 0) glossaryIssueChapterIds.push(ch.id);
      } else if (glossaryIssueCount > 0 && qualityIssueCount === 0 && gate.passed) {
        recommendedAction = 'glossary_repair';
        glossaryIssueChapterIds.push(ch.id);
      } else {
        recommendedAction = 'polish_external';
        qualityIssueChapterIds.push(ch.id);
        if (glossaryIssueCount > 0 || missingGlossaryCandidates > 0) {
          glossaryIssueChapterIds.push(ch.id);
        }
      }
    } else if (missingGlossaryCandidates > 0) {
      // Chapter passed QA, but has undiscovered canon terms worth reviewing/committing
      passedChapterIds.push(ch.id);
    } else {
      passedChapterIds.push(ch.id);
    }

    const topIssues = [
      ...lint.issues.slice(0, 4).map((i) => `[${i.ruleId}] ${i.ruleTitle}: ${i.snippet}`),
      ...gate.failedChecks.slice(0, 2).map((c) => `[PROSE_GATE:${c.id}] ${c.label}`),
    ].slice(0, 5);

    chapterAudits.push({
      chapterId: ch.id,
      chapterNumber: ch.number,
      titleEng: ch.titleEng,
      titleRus: ch.titleRus || `Глава ${ch.number}`,
      passed,
      score: lint.score,
      proseGatePassed: gate.passed,
      proseGateScore: gate.overallScore,
      glossaryIssueCount,
      genderIssueCount,
      qualityIssueCount,
      missingGlossaryCandidates,
      topIssues,
      recommendedAction,
    });
  }

  return {
    novelId: novel.id,
    auditedAt: new Date().toISOString(),
    totalTranslated: translatedChapters.length,
    passedCount: passedChapterIds.length,
    glossaryIssueChapterIds: Array.from(new Set(glossaryIssueChapterIds)),
    qualityIssueChapterIds: Array.from(new Set(qualityIssueChapterIds)),
    retranslateRecommendedChapterIds: Array.from(new Set(retranslateRecommendedChapterIds)),
    passedChapterIds,
    chapters: chapterAudits,
  };
}

export function applyAutoCanonPolicy(params: {
  db: StudioSqliteDatabase;
  novelId: string;
  chapterNumber: number;
  candidates: Array<{
    eng: string;
    rus_suggested: string;
    category: GlossaryCategory;
    gender?: GrammaticalGender;
    context_snippet?: string;
    confidence?: number;
  }>;
  confidenceThreshold?: number;
  overrideLayout?: Partial<NovelFolderBinding>;
  baseDataDir?: string;
}): AutoCanonCommitResult {
  const threshold = params.confidenceThreshold ?? 0.85;
  const { novels } = params.db.readAllNovels();
  const novelIdx = novels.findIndex((n) => n.id === params.novelId);
  if (novelIdx < 0) {
    throw new Error(`Новелла "${params.novelId}" не найдена.`);
  }
  const novel = novels[novelIdx];
  const layout = resolveNovelFolderLayout(novel, params.overrideLayout, params.baseDataDir);

  const filtered = filterScoutedTermsWithAgentS(params.candidates, novel.glossary);
  const nextGlossary: CanonicalGlossary = {
    realms: { ...novel.glossary.realms },
    characters: { ...novel.glossary.characters },
    sects_and_places: { ...novel.glossary.sects_and_places },
    system_and_terms: { ...novel.glossary.system_and_terms },
    units: { ...novel.glossary.units },
  };
  const nextMeta: Record<string, GlossaryTermMeta> = { ...(novel.glossaryMeta || {}) };
  const existingScoutMap = new Map<string, ScoutedTerm>(
    (novel.scoutedTerms || []).map((t) => [t.eng.toLowerCase(), t])
  );

  const committedTerms: AutoCanonCommitResult['committedTerms'] = [];
  const reviewTerms: AutoCanonCommitResult['reviewTerms'] = [];

  const VALID_CATEGORIES = new Set<GlossaryCategory>([
    'realms',
    'characters',
    'sects_and_places',
    'system_and_terms',
    'units',
  ]);
  const existingCanonLower = new Set<string>();
  for (const catMap of Object.values(nextGlossary)) {
    for (const k of Object.keys(catMap || {})) {
      existingCanonLower.add(k.trim().toLowerCase());
    }
  }

  for (const item of filtered) {
    const cleanEng = (item.eng || '').trim();
    const cleanRus = (item.rus_suggested || '').trim();
    if (!cleanEng || !cleanRus || !/[а-яёА-ЯЁ]/.test(cleanRus)) continue;
    if (existingCanonLower.has(cleanEng.toLowerCase())) continue;

    const category: GlossaryCategory = VALID_CATEGORIES.has(item.category)
      ? item.category
      : 'system_and_terms';
    const rawConf =
      typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? item.confidence
        : 0.8;
    const conf = Math.max(0, Math.min(1, rawConf));
    const isCharacterMissingGender =
      category === 'characters' && (!item.gender || item.gender === 'UNKNOWN');

    if (conf >= threshold && !isCharacterMissingGender) {
      nextGlossary[category][cleanEng] = cleanRus;
      existingCanonLower.add(cleanEng.toLowerCase());
      if (item.gender && item.gender !== 'UNKNOWN') {
        nextMeta[cleanEng] = { ...(nextMeta[cleanEng] || {}), gender: item.gender };
      }
      committedTerms.push({
        eng: cleanEng,
        rus: cleanRus,
        category,
        gender: item.gender,
        confidence: conf,
      });
    } else if (conf >= 0.5) {
      const reason = isCharacterMissingGender
        ? 'Персонаж без подтверждённого рода (M/F)'
        : `Низкая уверенность (${Math.round(conf * 100)}% < ${Math.round(threshold * 100)}%)`;
      reviewTerms.push({
        eng: cleanEng,
        rus_suggested: cleanRus,
        category,
        gender: item.gender || 'UNKNOWN',
        confidence: conf,
        reason,
        context_snippet: item.context_snippet,
      });
      if (!existingScoutMap.has(cleanEng.toLowerCase())) {
        existingScoutMap.set(cleanEng.toLowerCase(), {
          id: `scout-${params.chapterNumber}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          eng: cleanEng,
          rus_suggested: cleanRus,
          category,
          gender: item.gender || 'UNKNOWN',
          chapter_first_seen: params.chapterNumber,
          context_snippet: item.context_snippet || '',
          approved_for_glossary: false,
          confidence: conf,
        });
      }
    }
  }

  if (committedTerms.length > 0 || reviewTerms.length > 0) {
    const updatedNovel: NovelProject = {
      ...novel,
      glossary: nextGlossary,
      glossaryMeta: nextMeta,
      scoutedTerms: Array.from(existingScoutMap.values()),
    };
    const nextNovels = novels.map((n, idx) => (idx === novelIdx ? updatedNovel : n));
    params.db.writeAllNovels(nextNovels, { syncJsonMirror: true });
  }

  let writtenReviewPath: string | null = null;
  if (reviewTerms.length > 0) {
    writtenReviewPath = appendDeduplicatedGlossaryReview(
      layout.glossaryReviewPath,
      params.chapterNumber,
      reviewTerms
    );
  }

  return {
    committedTerms,
    reviewTerms,
    glossaryReviewPath: writtenReviewPath,
  };
}

export function appendDeduplicatedGlossaryReview(
  reviewPath: string,
  chapterNumber: number,
  terms: AutoCanonCommitResult['reviewTerms']
): string {
  const header = [
    '# Журнал спорных терминов (`glossary_review.md`)',
    '',
    '> Автоматически собранные термины с уверенностью `< 85%` или персонажи без подтверждённого рода. Конвейер продолжает работу без остановки; утвердить можно в вкладке **«Глоссарий»** студии.',
    '',
    '| Глава | Оригинал | Предложенный перевод | Категория | Род | Уверенность | Причина | Контекст |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ].join('\n');

  let existingContent = '';
  const existingKeys = new Set<string>();
  if (fs.existsSync(reviewPath)) {
    existingContent = fs.readFileSync(reviewPath, 'utf-8');
    for (const line of existingContent.split(/\r?\n/)) {
      const m = line.match(/^\|\s*[^|]+\|\s*`([^`]+)`\s*\|/);
      if (m) existingKeys.add(m[1].trim().toLowerCase());
    }
  } else {
    existingContent = header;
  }

  const escapeCell = (s: string) =>
    (s || '').replace(/\|/g, '\\|').replace(/`/g, "'").replace(/\r?\n/g, ' ').trim();
  const newRows: string[] = [];
  for (const t of terms) {
    const safeEng = escapeCell(t.eng);
    const key = safeEng.toLowerCase();
    if (!key || existingKeys.has(key)) continue;
    existingKeys.add(key);
    newRows.push(
      `| Гл. ${chapterNumber} | \`${safeEng}\` | ${escapeCell(t.rus_suggested)} | ${escapeCell(t.category)} | ${escapeCell(t.gender || 'UNKNOWN')} | ${Math.round(t.confidence * 100)}% | ${escapeCell(t.reason)} | ${escapeCell((t.context_snippet || '').slice(0, 120))} |`
    );
  }

  if (newRows.length > 0) {
    const base = existingContent.trimEnd();
    atomicWriteFileSync(reviewPath, `${base}\n${newRows.join('\n')}\n`);
  }
  return reviewPath;
}

export function writeVerifiedChapterToFolders(
  novel: NovelProject,
  chapter: ChapterRecord,
  override?: Partial<NovelFolderBinding>,
  baseDataDir?: string
): { rusFilePath: string; exportFiles: string[] } {
  const layout = resolveNovelFolderLayout(novel, override, baseDataDir);
  fs.mkdirSync(layout.rusDir, { recursive: true });
  fs.mkdirSync(layout.exportDir, { recursive: true });

  const fileName = formatRusChapterFilename(chapter);
  const rusFilePath = path.join(layout.rusDir, fileName);

  const normalizedTitle = (chapter.titleRus || `Глава ${chapter.number}`).trim();
  const normalizedBody = (chapter.rusText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const filePayload = `${normalizedTitle}\n\n${normalizedBody}\n`;
  atomicWriteFileSync(rusFilePath, filePayload);

  // Remove stale quarantine artifact for this chapter if it now passed
  const quarantineTxt = path.join(layout.quarantineDir, fileName);
  const quarantineReport = path.join(layout.quarantineDir, `${path.basename(fileName, '.txt')}.qa-report.md`);
  if (fs.existsSync(quarantineTxt)) fs.unlinkSync(quarantineTxt);
  if (fs.existsSync(quarantineReport)) fs.unlinkSync(quarantineReport);

  const verifiedChapters = novel.chapters
    .map((c) => (c.id === chapter.id ? chapter : c))
    .filter((c) => c.verified && c.rusText?.trim())
    .sort((a, b) => a.number - b.number);

  const exportFiles: string[] = [];
  if (verifiedChapters.length > 0) {
    const packages = buildRulateExportPackages(
      novel.rusTitle || novel.name,
      verifiedChapters.map((c) => ({
        number: c.number,
        titleRus: c.titleRus || `Глава ${c.number}`,
        contentRus: c.rusText,
      })),
      10
    );
    for (const pkg of packages) {
      const target = path.join(layout.exportDir, pkg.filename);
      atomicWriteFileSync(target, pkg.content.replace(/\r\n/g, '\n'));
      exportFiles.push(target);
    }
  }

  return { rusFilePath, exportFiles };
}

export function exportVerifiedChaptersToFolders(
  novel: NovelProject,
  override?: Partial<NovelFolderBinding>,
  baseDataDir?: string
): { exportedChaptersCount: number; rusFiles: string[]; exportFiles: string[]; layout: ResolvedNovelFolderLayout } {
  const layout = resolveNovelFolderLayout(novel, override, baseDataDir);
  const verifiedChapters = novel.chapters
    .filter((c) => (c.verified || c.translated) && c.rusText?.trim() && c.status !== 'quarantined')
    .sort((a, b) => a.number - b.number);

  fs.mkdirSync(layout.rusDir, { recursive: true });
  fs.mkdirSync(layout.exportDir, { recursive: true });

  const rusFiles: string[] = [];
  for (const ch of verifiedChapters) {
    const fileName = formatRusChapterFilename(ch);
    const target = path.join(layout.rusDir, fileName);
    const title = (ch.titleRus || `Глава ${ch.number}`).trim();
    const body = ch.rusText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    atomicWriteFileSync(target, `${title}\n\n${body}\n`);
    rusFiles.push(target);
  }

  const exportFiles: string[] = [];
  if (verifiedChapters.length > 0) {
    const packages = buildRulateExportPackages(
      novel.rusTitle || novel.name,
      verifiedChapters.map((c) => ({
        number: c.number,
        titleRus: c.titleRus || `Глава ${c.number}`,
        contentRus: c.rusText,
      })),
      10
    );
    for (const pkg of packages) {
      const target = path.join(layout.exportDir, pkg.filename);
      atomicWriteFileSync(target, pkg.content.replace(/\r\n/g, '\n'));
      exportFiles.push(target);
    }
  }

  return {
    exportedChaptersCount: verifiedChapters.length,
    rusFiles,
    exportFiles,
    layout,
  };
}

export function writeQuarantinedChapterToFolder(
  novel: NovelProject,
  chapter: ChapterRecord,
  reason: string,
  qaDetails: string[],
  override?: Partial<NovelFolderBinding>,
  baseDataDir?: string
): { quarantineFilePath: string; reportFilePath: string } {
  const layout = resolveNovelFolderLayout(novel, override, baseDataDir);
  fs.mkdirSync(layout.quarantineDir, { recursive: true });

  const fileName = formatRusChapterFilename(chapter);
  const quarantineFilePath = path.join(layout.quarantineDir, fileName);
  const reportFilePath = path.join(
    layout.quarantineDir,
    `${path.basename(fileName, '.txt')}.qa-report.md`
  );

  const normalizedBody = (chapter.rusText || '').replace(/\r\n/g, '\n').trim();
  atomicWriteFileSync(
    quarantineFilePath,
    `${chapter.titleRus || `Глава ${chapter.number}`}\n\n${normalizedBody}\n`
  );

  const reportMd = [
    `# Карантин QA · Глава ${chapter.number}`,
    '',
    `- **Новелла:** ${novel.rusTitle || novel.name} (\`${novel.id}\`)`,
    `- **Причина:** ${reason}`,
    `- **Время:** ${new Date().toISOString()}`,
    '',
    '## Обнаруженные дефекты',
    ...(qaDetails.length > 0 ? qaDetails.map((d) => `- ${d}`) : ['- Не прошла жёсткий порог `PROSE_GATE` / `qa-linter`.']),
    '',
    '## Как исправить',
    '1. Откройте главу в редакторе студии или запустите точечный ремонт (`verify_and_repair` / `glossary_repair`).',
    '2. После прохождения QA файл автоматически переместится в `RUS/` и попадёт в пакет `EXPORT/`.',
  ].join('\n');
  atomicWriteFileSync(reportFilePath, `${reportMd}\n`);

  return { quarantineFilePath, reportFilePath };
}
