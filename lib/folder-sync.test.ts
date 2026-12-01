import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StudioSqliteDatabase } from './sqlite-db-server.ts';
import {
  applyAutoCanonPolicy,
  auditTranslatedChapters,
  exportVerifiedChaptersToFolders,
  inspectNovelFolderStatus,
  parseChapterMetadataFromFilenameAndContent,
  resolveNovelFolderLayout,
  syncNovelWithFolders,
  writeQuarantinedChapterToFolder,
  writeVerifiedChapterToFolders,
} from './folder-sync-server.ts';
import {
  dispatchStudioMcpTool,
  STUDIO_MCP_TOOL_DEFINITIONS,
} from './studio-mcp-tools-server.ts';
import {
  buildAntigravityHeadlessPrompt,
  buildAntigravityWorkflowCommand,
  StudioPipelineJobBroker,
} from './job-broker.ts';
import { sanitizeClientLlmConfig } from './api-security.ts';
import { DEFAULT_LLM_PROVIDER_CONFIG } from './qa-linter.ts';
import { INITIAL_NOVELS, type NovelProject } from './seed-data.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestNovel(id = 'test-novel'): NovelProject {
  const base = INITIAL_NOVELS[0];
  return {
    ...base,
    id,
    name: 'Test Cultivation Novel',
    rusTitle: 'Тестовая новелла культивации',
    chapters: [],
    scoutedTerms: [],
  };
}

test('Folder Sync: filename parsing, ENG/RUS sync, SHA-256 skip/update, RUS_BACKUP_ORIGINAL, and external RUS attach', async () => {
  const tmpRoot = makeTempDir('perevod3-folder-sync-');
  const dbPath = path.join(tmpRoot, 'studio.db');
  const engDir = path.join(tmpRoot, 'Novel_ENG');
  const rusDir = path.join(tmpRoot, 'Novel_RUS');
  fs.mkdirSync(engDir, { recursive: true });
  fs.mkdirSync(rusDir, { recursive: true });

  // Verify diverse filename parsing
  const p1 = parseChapterMetadataFromFilenameAndContent(
    'Chapter 12 - Refining Pill.txt',
    'Chapter 12: Refining the Blood Pill\n\nLin Xuan entered the hall.',
    1
  );
  assert.equal(p1.chapterNumber, 12);
  assert.equal(p1.title, 'Chapter 12: Refining the Blood Pill');
  assert.equal(p1.body, 'Lin Xuan entered the hall.');

  const pSplit = parseChapterMetadataFromFilenameAndContent(
    'ch-7-2.md',
    'Lin Xuan stepped out.',
    1
  );
  assert.equal(pSplit.chapterNumber, 7);
  assert.equal(pSplit.subPart, '7.2');

  // Populate ENG/ with 2 chapters and RUS/ with 1 external translation
  fs.writeFileSync(
    path.join(engDir, 'Chapter_0001.txt'),
    'Chapter 1: Stone Demon Sect\n\nLin Xuan held 10 Spirit Stones inside the Stone Demon Sect.',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(engDir, 'Chapter_0002.txt'),
    'Chapter 2: Su Qingxue\n\nSu Qingxue spoke softly to Lin Xuan.',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(rusDir, 'Chapter_0001_RUS.txt'),
    'Глава 1. Секта Каменных Демонов\n\nЛинь Сюань держал 10 духовных камней в Секте Каменных Демонов.',
    'utf-8'
  );

  const db = new StudioSqliteDatabase({ sqlitePath: dbPath, jsonMirrorPath: null });
  try {
    const novel = makeTestNovel();
    db.writeAllNovels([novel], { syncJsonMirror: false });

    const layout = resolveNovelFolderLayout(novel, { engDir, rusDir });
    assert.equal(layout.engDir, path.resolve(engDir));
    assert.equal(layout.rusDir, path.resolve(rusDir));

    // First sync imports ch-1 (with attached external RUS) and ch-2 (pending)
    const sync1 = await syncNovelWithFolders(db, novel.id, { engDir, rusDir });
    assert.equal(sync1.importedNewCount, 2);
    assert.equal(sync1.attachedExternalRusCount, 1);
    assert.deepEqual(sync1.pendingChapterIds, ['ch-2']);
    assert.equal(sync1.novel.chapters[0].importedExternally, true);
    assert.equal(sync1.novel.chapters[1].translated, false);

    // Second sync with unchanged files skips both
    const sync2 = await syncNovelWithFolders(db, novel.id, { engDir, rusDir });
    assert.equal(sync2.importedNewCount, 0);
    assert.equal(sync2.updatedFromEngCount, 0);
    assert.equal(sync2.skippedUnchangedCount, 2);

    // Editing ENG file triggers backup of prior RUS into RUS_BACKUP_ORIGINAL/
    fs.writeFileSync(
      path.join(engDir, 'Chapter_0001.txt'),
      'Chapter 1: Stone Demon Sect\n\nLin Xuan held 20 Spirit Stones inside the Stone Demon Sect.',
      'utf-8'
    );
    const sync3 = await syncNovelWithFolders(db, novel.id, { engDir, rusDir });
    assert.equal(sync3.updatedFromEngCount, 1);
    const backupFile = path.join(layout.backupDir, 'Chapter_0001_RUS.txt');
    assert.equal(fs.existsSync(backupFile), true, 'Original RUS must be backed up to RUS_BACKUP_ORIGINAL/');
    assert.ok(fs.readFileSync(backupFile, 'utf-8').includes('10 духовных камней'));

    // Folder status report reflects live counts
    const status = await inspectNovelFolderStatus(sync3.novel);
    assert.equal(status.engFileCount, 2);
    assert.equal(status.rusFileCount, 1);
    assert.equal(status.pendingCount, 1);
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('External Audit, Auto-Canon Policy (>= 0.85 SQLite / < 0.85 glossary_review.md), Export & Quarantine', () => {
  const tmpRoot = makeTempDir('perevod3-audit-canon-');
  const dbPath = path.join(tmpRoot, 'studio.db');
  const engDir = path.join(tmpRoot, 'ENG');
  const rusDir = path.join(tmpRoot, 'RUS');

  const db = new StudioSqliteDatabase({ sqlitePath: dbPath, jsonMirrorPath: null });
  try {
    const novel: NovelProject = {
      ...makeTestNovel('audit-novel'),
      folderBinding: { engDir, rusDir },
      chapters: [
        {
          ...INITIAL_NOVELS[0].chapters[0],
          id: 'ch-1',
          number: 1,
          verified: true,
          translated: true,
          status: 'verified',
        },
        {
          id: 'ch-2',
          number: 2,
          titleEng: 'Chapter 2: Broken Canon and Gender',
          titleRus: 'Глава 2. Ошибки',
          engText: 'Su Qingxue smiled and gave Lin Xuan 10 Spirit Stones at the Stone Demon Sect.',
          rusText: 'Су Цинсюэ улыбнулся и отдал герою камни в неизвестной секте.',
          scouted: false,
          translated: true,
          edited: false,
          verified: false,
          importedExternally: true,
          status: 'translated',
          wordCountEng: 14,
          wordCountRus: 10,
          lastUpdated: '2026-12-01 00:00',
        },
      ],
    };
    db.writeAllNovels([novel], { syncJsonMirror: false });

    // 1. Audit separates clean vs glossary/quality issues
    const audit = auditTranslatedChapters(novel);
    assert.equal(audit.totalTranslated, 2);
    assert.ok(audit.passedChapterIds.includes('ch-1'));
    assert.ok(
      audit.glossaryIssueChapterIds.includes('ch-2'),
      'ch-2 must be flagged for glossary/gender issues'
    );

    // 2. Auto-Canon policy commits >= 0.85 with known gender, logs < 0.85 or UNKNOWN character gender to glossary_review.md
    const canonRes = applyAutoCanonPolicy({
      db,
      novelId: novel.id,
      chapterNumber: 2,
      candidates: [
        {
          eng: 'Azure Lotus Peak',
          rus_suggested: 'Пик Лазурного Лотоса',
          category: 'sects_and_places',
          confidence: 0.94,
          context_snippet: 'At Azure Lotus Peak...',
        },
        {
          eng: 'Elder Mo',
          rus_suggested: 'старейшина Мо',
          category: 'characters',
          gender: 'UNKNOWN',
          confidence: 0.91,
          context_snippet: 'Elder Mo arrived.',
        },
        {
          eng: 'Crimson Pill',
          rus_suggested: 'Багровая пилюля',
          category: 'system_and_terms',
          confidence: 0.72,
          context_snippet: 'A Crimson Pill glowed.',
        },
      ],
    });
    assert.equal(canonRes.committedTerms.length, 1);
    assert.equal(canonRes.committedTerms[0].eng, 'Azure Lotus Peak');
    assert.equal(canonRes.reviewTerms.length, 2);
    assert.ok(canonRes.glossaryReviewPath && fs.existsSync(canonRes.glossaryReviewPath));

    const reviewMd = fs.readFileSync(canonRes.glossaryReviewPath!, 'utf-8');
    assert.ok(reviewMd.includes('`Elder Mo`'));
    assert.ok(reviewMd.includes('`Crimson Pill`'));

    // Deduplication check: running again does not duplicate rows
    applyAutoCanonPolicy({
      db,
      novelId: novel.id,
      chapterNumber: 3,
      candidates: [
        {
          eng: 'Elder Mo',
          rus_suggested: 'старейшина Мо',
          category: 'characters',
          gender: 'UNKNOWN',
          confidence: 0.91,
        },
      ],
    });
    const reviewRowsAfter = fs
      .readFileSync(canonRes.glossaryReviewPath!, 'utf-8')
      .split('\n')
      .filter((l) => l.includes('`Elder Mo`'));
    assert.equal(reviewRowsAfter.length, 1);

    // 3. Verified export writes Unix LF to RUS/ and Rulate package to EXPORT/
    const exp = writeVerifiedChapterToFolders(novel, novel.chapters[0]);
    assert.equal(fs.existsSync(exp.rusFilePath), true);
    assert.equal(fs.readFileSync(exp.rusFilePath, 'utf-8').includes('\r'), false);
    assert.ok(exp.exportFiles.length >= 1);

    const bulkExp = exportVerifiedChaptersToFolders(novel);
    assert.equal(bulkExp.exportedChaptersCount, 2);

    // 4. Quarantine writes draft + .qa-report.md into QUARANTINE/
    const q = writeQuarantinedChapterToFolder(
      novel,
      novel.chapters[1],
      'PROSE_GATE failed',
      ['[CHARACTER_GENDER_MISMATCH] Су Цинсюэ улыбнулся']
    );
    assert.equal(fs.existsSync(q.quarantineFilePath), true);
    assert.equal(fs.existsSync(q.reportFilePath), true);
    assert.ok(fs.readFileSync(q.reportFilePath, 'utf-8').includes('CHARACTER_GENDER_MISMATCH'));
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Studio MCP Tools & E2E stdio JSON-RPC Server + Antigravity Agent Job Broker', async () => {
  const tmpRoot = makeTempDir('perevod3-mcp-e2e-');
  const dbPath = path.join(tmpRoot, 'studio.db');
  const engDir = path.join(tmpRoot, 'ENG');
  const rusDir = path.join(tmpRoot, 'RUS');
  fs.mkdirSync(engDir, { recursive: true });
  const seedCh = INITIAL_NOVELS[0].chapters[0];
  fs.writeFileSync(
    path.join(engDir, 'Chapter_0001.txt'),
    `${seedCh.titleEng}\n\n${seedCh.engText}`,
    'utf-8'
  );

  const db = new StudioSqliteDatabase({ sqlitePath: dbPath, jsonMirrorPath: null });
  try {
    const novel = makeTestNovel('mcp-novel');
    novel.folderBinding = { engDir, rusDir };
    db.writeAllNovels([novel], { syncJsonMirror: false });

    // 1. Direct MCP tool dispatch cycle
    const syncOut = await dispatchStudioMcpTool(
      'studio_sync_eng_folder',
      { novelId: novel.id, engDir, rusDir },
      { db }
    );
    assert.equal(syncOut.ok, true);
    assert.deepEqual(syncOut.pendingChapterIds, ['ch-1']);

    const packet = await dispatchStudioMcpTool(
      'studio_get_chapter_packet',
      { novelId: novel.id, chapterId: 'ch-1' },
      { db }
    );
    assert.equal(packet.ok, true);
    assert.ok(String(packet.anchoredEngText).includes('#p0]'));

    const gate = await dispatchStudioMcpTool(
      'studio_apply_mechanical_gate',
      {
        novelId: novel.id,
        chapterId: 'ch-1',
        titleRus: seedCh.titleRus,
        rusText: seedCh.rusText,
      },
      { db }
    );
    assert.equal(gate.ok, true);
    assert.equal(gate.lintPassed, true);

    const commitRes = await dispatchStudioMcpTool(
      'studio_commit_verified_chapter',
      {
        novelId: novel.id,
        chapterId: 'ch-1',
        titleRus: seedCh.titleRus,
        rusText: seedCh.rusText,
        engineUsed: 'antigravity-agent:test',
      },
      { db }
    );
    assert.equal(commitRes.ok, true);
    assert.equal(commitRes.status, 'verified');
    assert.ok(fs.existsSync(String(commitRes.outputPath)));

    // 2. Antigravity Workflow Command & JobBroker mock agy runner
    const wfCmd = buildAntigravityWorkflowCommand({
      novelId: novel.id,
      mode: 'glossary_repair',
      llmConfig: DEFAULT_LLM_PROVIDER_CONFIG,
      targetChapterIds: ['ch-1'],
      engDir,
      rusDir,
    });
    assert.ok(wfCmd.startsWith('/run-workflow Run scripts/workflows/translate_novel_workflow.py'));
    assert.ok(wfCmd.includes('"job_mode":"glossary_repair"'));
    assert.ok(wfCmd.includes('"pass2_critic":"gemini-4-neon-high"'));

    const singlePrompt = buildAntigravityHeadlessPrompt({
      novel,
      targetChapterIds: ['ch-1'],
      mode: 'polish_external',
      llmConfig: DEFAULT_LLM_PROVIDER_CONFIG,
    });
    assert.ok(singlePrompt.includes('translate-folder-chapter'));
    assert.ok(singlePrompt.includes('blind-stylist'));

    let runnerInvoked = false;
    const broker = new StudioPipelineJobBroker(db, {
      agyAgentRunner: async (req) => {
        runnerInvoked = true;
        req.onLog('Antigravity Test', 'Executing mock MCP agent');
        db.patchChapterAtomic(req.novel.id, 'ch-1', (cur) => ({
          ...cur,
          rusText: 'Линь Сюань получил 5 духовных камней в Секте Каменных Демонов.',
          verified: true,
          status: 'verified',
        }));
      },
    });
    const started = broker.startJob({
      novelId: novel.id,
      targetChapterIds: ['ch-1'],
      mode: 'glossary_repair',
      llmConfig: DEFAULT_LLM_PROVIDER_CONFIG,
    });
    assert.equal(started.ok, true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(runnerInvoked, true);
    const finishedJob = broker.getJob(started.job.id);
    assert.equal(finishedJob?.status, 'completed');
    assert.equal(finishedJob?.completedChapters, 1);

    // 3. E2E stdio JSON-RPC handshake on scripts/studio-mcp-server.ts
    const mcpResponses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const child = spawn(process.execPath, ['scripts/studio-mcp-server.ts'], {
        cwd: process.cwd(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const parsed: Array<Record<string, unknown>> = [];
      let buf = '';
      child.stdout.on('data', (chunk: Buffer | string) => {
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (line.trim()) parsed.push(JSON.parse(line));
        }
      });
      child.on('error', reject);
      child.on('close', () => resolve(parsed));

      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`
      );
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`
      );
      child.stdin.end();
    });

    assert.equal(mcpResponses.length, 2);
    const initRes = mcpResponses[0].result as { serverInfo?: { name?: string } };
    assert.equal(initRes?.serverInfo?.name, 'perevod3-studio');
    const listRes = mcpResponses[1].result as { tools?: Array<{ name: string }> };
    assert.equal(listRes?.tools?.length, STUDIO_MCP_TOOL_DEFINITIONS.length);
    assert.equal(listRes?.tools?.length, 8);
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Edge Cases (Non-Standard Folders & Files): BOM/CRLF, Cyrillic paths/filenames, corrupt EPUB, empty/junk files, orphan RUS, Japanese/Korean sources, immutable backup', async () => {
  const tmpRoot = makeTempDir('perevod3-edge-folders-');
  const dbPath = path.join(tmpRoot, 'studio.db');
  // Non-standard Cyrillic + spaces + parentheses + brackets folder path
  const engDir = path.join(tmpRoot, 'Новелла (Том 1) [ENG]');
  const rusDir = path.join(tmpRoot, 'Новелла (Том 1) [RUS]');
  fs.mkdirSync(engDir, { recursive: true });
  fs.mkdirSync(rusDir, { recursive: true });

  // 1. UTF-8 BOM + CRLF + zero-width space + scraper noise
  fs.writeFileSync(
    path.join(engDir, 'Chapter_0001.txt'),
    '\uFEFF\u200BChapter 1: BOM & Windows CRLF\r\n\r\nLin Xuan stepped into the Stone Demon Sect.\r\n\r\nRead latest chapters at novelfull.com\r\n\r\nHe carried 12 Spirit Stones.',
    'utf-8'
  );
  // 2. Cyrillic filename with en-dash
  fs.writeFileSync(
    path.join(engDir, 'Глава 15 — Прорыв.txt'),
    'Глава 15. Прорыв\n\nLin Xuan meditated silently.',
    'utf-8'
  );
  // 3. Number only inside content (filename has no digits)
  fs.writeFileSync(
    path.join(engDir, 'bonus_vault.md'),
    '# Chapter 42: The Hidden Vault\n\nSu Qingxue opened the stone door.',
    'utf-8'
  );
  // 4. Japanese ruby/gikun + Korean Hangul mobile single-line dump
  fs.writeFileSync(
    path.join(engDir, 'Chapter_0050.txt'),
    'Chapter 50: Ruby & Hangul\n\n｜剣《つるぎ》が光った。\n린쉬안은 검을 들었다.\n차가운 기운이 퍼졌다.\n그는 앞으로 나아갔다.',
    'utf-8'
  );
  // 5. Junk / bad files inside ENG/ (must be ignored gracefully, never crash)
  fs.writeFileSync(path.join(engDir, 'empty.txt'), '', 'utf-8');
  fs.writeFileSync(path.join(engDir, 'whitespace_only.md'), '   \r\n\t  \n', 'utf-8');
  fs.writeFileSync(path.join(engDir, 'corrupt.epub'), Buffer.from([0x00, 0xff, 0xde, 0xad, 0xbe, 0xef]));
  fs.writeFileSync(path.join(engDir, 'cover.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  fs.writeFileSync(path.join(engDir, '.DS_Store'), 'junk', 'utf-8');
  fs.mkdirSync(path.join(engDir, 'nested_backup_folder'), { recursive: true });

  // 6. Matching external RUS for ch-1 + orphan RUS file with no ENG match
  fs.writeFileSync(
    path.join(rusDir, 'Chapter_0001_RUS.txt'),
    '\uFEFFГлава 1. Первичная версия\r\n\r\nЛинь Сюань вошёл в Секту Каменных Демонов.\r\n\r\nПри нём было 12 духовных камней.',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(rusDir, 'Chapter_0099_RUS.txt'),
    'Глава 99. Осиротевший перевод\n\nЭтот файл не имеет оригинала в ENG.',
    'utf-8'
  );

  const db = new StudioSqliteDatabase({ sqlitePath: dbPath, jsonMirrorPath: null });
  try {
    const novel = makeTestNovel('edge-novel');
    db.writeAllNovels([novel], { syncJsonMirror: false });

    const sync1 = await syncNovelWithFolders(db, novel.id, { engDir, rusDir });
    // Only the 4 valid non-empty ENG chapters should be imported (empty/whitespace/corrupt.epub/cover.jpg/.DS_Store/dir skipped)
    assert.equal(sync1.importedNewCount, 4);
    assert.equal(sync1.attachedExternalRusCount, 1);

    const byNum = new Map(sync1.novel.chapters.map((c) => [c.number, c]));
    assert.ok(byNum.has(1), 'BOM chapter 1 must parse');
    assert.equal(byNum.get(1)!.titleEng, 'Chapter 1: BOM & Windows CRLF');
    assert.ok(byNum.has(15), 'Cyrillic filename Глава 15 must parse');
    assert.ok(byNum.has(42), 'Number-in-content-only Chapter 42 must parse');
    assert.ok(byNum.has(50), 'Japanese/Korean chapter 50 must parse');
    assert.ok(
      byNum.get(50)!.engText.includes('<gikun') || byNum.get(50)!.engText.includes('剣'),
      'Japanese ruby markup must be parsed cleanly'
    );
    assert.equal(byNum.has(99), false, 'Orphan RUS chapter 99 must not create phantom ENG chapter');

    // Immutable RUS_BACKUP_ORIGINAL test across TWO sequential ENG edits
    const layout = resolveNovelFolderLayout(sync1.novel, { engDir, rusDir });
    fs.writeFileSync(
      path.join(engDir, 'Chapter_0001.txt'),
      'Chapter 1: Edit V2\n\nLin Xuan carried 25 Spirit Stones.',
      'utf-8'
    );
    const sync2 = await syncNovelWithFolders(db, novel.id, { engDir, rusDir });
    assert.equal(sync2.updatedFromEngCount, 1);
    const backupFile = path.join(layout.backupDir, 'Chapter_0001_RUS.txt');
    assert.equal(fs.existsSync(backupFile), true);
    const firstBackupSnapshot = fs.readFileSync(backupFile, 'utf-8');
    assert.ok(firstBackupSnapshot.includes('Первичная версия'));

    // Modify RUS in DB and edit ENG a second time — RUS_BACKUP_ORIGINAL must keep FIRST original backup!
    db.patchChapterAtomic(novel.id, byNum.get(1)!.id, (cur) => ({
      ...cur,
      rusText: 'Вторая промежуточная версия перевода.',
    }));
    fs.writeFileSync(
      path.join(engDir, 'Chapter_0001.txt'),
      'Chapter 1: Edit V3\n\nLin Xuan carried 99 Spirit Stones.',
      'utf-8'
    );
    await syncNovelWithFolders(db, novel.id, { engDir, rusDir });
    assert.equal(
      fs.readFileSync(backupFile, 'utf-8'),
      firstBackupSnapshot,
      'Original backup in RUS_BACKUP_ORIGINAL/ must remain immutable across repeated overwrites'
    );
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Adversarial External Translations Audit & Quarantine-to-Verified Cleanup Lifecycle', async () => {
  const tmpRoot = makeTempDir('perevod3-adversarial-audit-');
  const dbPath = path.join(tmpRoot, 'studio.db');
  const engDir = path.join(tmpRoot, 'ENG');
  const rusDir = path.join(tmpRoot, 'RUS');
  fs.mkdirSync(engDir, { recursive: true });

  const seedCh = INITIAL_NOVELS[0].chapters[0];
  const db = new StudioSqliteDatabase({ sqlitePath: dbPath, jsonMirrorPath: null });
  try {
    const novel: NovelProject = {
      ...makeTestNovel('adv-audit-novel'),
      folderBinding: { engDir, rusDir },
      chapters: [
        // 1. Clean verified chapter
        {
          ...seedCh,
          id: 'ch-1',
          number: 1,
          verified: true,
          translated: true,
          status: 'verified',
        },
        // 2. Truncated translation with severe paragraph drift (10 ENG paragraphs vs 1 RUS paragraph)
        {
          id: 'ch-2',
          number: 2,
          titleEng: 'Chapter 2: Truncated External',
          titleRus: 'Глава 2. Обрезанный перевод',
          engText: Array.from({ length: 10 }, (_, i) => `Paragraph ${i + 1}: Lin Xuan cultivated Spirit Stones in the Stone Demon Sect.`).join('\n\n'),
          rusText: 'Линь Сюань просто посидел и всё закончилось.',
          scouted: false,
          translated: true,
          edited: false,
          verified: false,
          importedExternally: true,
          status: 'translated',
          wordCountEng: 110,
          wordCountRus: 7,
          lastUpdated: '2026-12-01 00:00',
        },
        // 3. Untranslated English leakage inside Russian translation
        {
          id: 'ch-3',
          number: 3,
          titleEng: 'Chapter 3: English Leak',
          titleRus: 'Глава 3. Утечка латиницы',
          engText: 'Lin Xuan drew his sword and attacked the Stone Demon Sect elder with 500 Spirit Stones.',
          rusText: 'Линь Сюань выхватил меч and attacked the Stone Demon Sect elder with 500 Spirit Stones right away.',
          scouted: false,
          translated: true,
          edited: false,
          verified: false,
          importedExternally: true,
          status: 'translated',
          wordCountEng: 16,
          wordCountRus: 16,
          lastUpdated: '2026-12-01 00:00',
        },
      ],
    };
    db.writeAllNovels([novel], { syncJsonMirror: false });

    const audit = auditTranslatedChapters(novel);
    assert.ok(audit.passedChapterIds.includes('ch-1'));
    const ch2Report = audit.chapters.find((c) => c.chapterId === 'ch-2');
    assert.ok(ch2Report);
    assert.equal(ch2Report.passed, false);
    assert.equal(ch2Report.recommendedAction, 'retranslate_full', 'Severe paragraph drift must recommend retranslate_full');
    assert.ok(audit.retranslateRecommendedChapterIds.includes('ch-2'));

    const ch3Report = audit.chapters.find((c) => c.chapterId === 'ch-3');
    assert.ok(ch3Report);
    assert.equal(ch3Report.passed, false);
    assert.ok(
      ch3Report.topIssues.some((t) => t.includes('LATIN_LEAKAGE_AND_BRACKETS')),
      'English leakage must be flagged by LATIN_LEAKAGE_AND_BRACKETS'
    );

    // Reject empty rusText without mutating existing chapter
    const emptyCommit = await dispatchStudioMcpTool(
      'studio_commit_verified_chapter',
      { novelId: novel.id, chapterId: 'ch-1', rusText: '   ' },
      { db }
    );
    assert.equal(emptyCommit.ok, false);
    const ch1Unchanged = db.getChapterById(novel.id, 'ch-1');
    assert.equal(ch1Unchanged?.chapter.verified, true, 'Empty commit must not damage existing verified chapter');

    // Quarantine -> Fix -> Verify lifecycle on ch-1 (using a copy as ch-4)
    db.writeAllNovels(
      [
        {
          ...novel,
          chapters: [
            ...novel.chapters,
            {
              ...seedCh,
              id: 'ch-4',
              number: 4,
              rusText: '',
              translated: false,
              verified: false,
              status: 'pending',
            },
          ],
        },
      ],
      { syncJsonMirror: false }
    );

    // First attempt: broken garbage translation -> must be QUARANTINED and NOT written to RUS/
    const badCommit = await dispatchStudioMcpTool(
      'studio_commit_verified_chapter',
      {
        novelId: novel.id,
        chapterId: 'ch-4',
        titleRus: 'Глава 4. Сломанная',
        rusText: 'Broken English text with zero numbers and wrong names.',
      },
      { db }
    );
    assert.equal(badCommit.ok, true);
    assert.equal(badCommit.status, 'quarantined');
    const layout = resolveNovelFolderLayout(novel);
    const qFile = path.join(layout.quarantineDir, 'Chapter_0004_RUS.txt');
    const qReport = path.join(layout.quarantineDir, 'Chapter_0004_RUS.qa-report.md');
    const rusFile4 = path.join(layout.rusDir, 'Chapter_0004_RUS.txt');
    assert.equal(fs.existsSync(qFile), true, 'Broken commit must land in QUARANTINE/');
    assert.equal(fs.existsSync(qReport), true, 'Quarantine must emit .qa-report.md');
    assert.equal(fs.existsSync(rusFile4), false, 'Broken commit must NEVER overwrite RUS/');

    // Second attempt: clean verified translation -> transitions to verified, writes RUS/, deletes stale QUARANTINE/ files!
    const goodCommit = await dispatchStudioMcpTool(
      'studio_commit_verified_chapter',
      {
        novelId: novel.id,
        chapterId: 'ch-4',
        titleRus: 'Глава 4. Пробуждение Панели Бесконечных Талантов',
        rusText: seedCh.rusText,
      },
      { db }
    );
    assert.equal(goodCommit.ok, true);
    assert.equal(goodCommit.status, 'verified');
    assert.equal(fs.existsSync(rusFile4), true, 'Verified commit must write to RUS/');
    assert.equal(fs.existsSync(qFile), false, 'Stale quarantine file must be cleaned up after verification');
    assert.equal(fs.existsSync(qReport), false, 'Stale quarantine report must be cleaned up after verification');
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Hostile Auto-Canon, 5-Invariant Stylist Rollback, Malformed Stdio MCP, JobBroker Failure/Cancel & Security Sanitizer', async () => {
  const tmpRoot = makeTempDir('perevod3-hostile-');
  const dbPath = path.join(tmpRoot, 'studio.db');
  const engDir = path.join(tmpRoot, 'ENG');
  const rusDir = path.join(tmpRoot, 'RUS');
  const db = new StudioSqliteDatabase({ sqlitePath: dbPath, jsonMirrorPath: null });

  try {
    const novel = makeTestNovel('hostile-novel');
    novel.folderBinding = { engDir, rusDir };
    novel.chapters = [
      {
        ...INITIAL_NOVELS[0].chapters[0],
        id: 'ch-1',
        number: 1,
        verified: false,
        status: 'pending',
      },
    ];
    db.writeAllNovels([novel], { syncJsonMirror: false });

    // 1. Hostile Auto-Canon inputs
    const canonOut = applyAutoCanonPolicy({
      db,
      novelId: novel.id,
      chapterNumber: 1,
      candidates: [
        // Non-Cyrillic English echo -> MUST be rejected
        { eng: 'Golden Sword', rus_suggested: 'Golden Sword', category: 'system_and_terms', confidence: 0.99 },
        // Case-insensitive duplicate of existing canon ("Spirit Stone") -> MUST be skipped
        { eng: 'spirit stone', rus_suggested: 'камень духа', category: 'system_and_terms', confidence: 0.99 },
        // Out-of-bounds confidence (> 1) + valid Cyrillic -> clamped to 1.0 & committed
        { eng: 'Jade Pavilion', rus_suggested: 'Нефритовый Павильон', category: 'sects_and_places', confidence: 1.75 },
        // Low noise (< 0.5) -> ignored completely
        { eng: 'Random Pebble', rus_suggested: 'Случайный камушек', category: 'system_and_terms', confidence: 0.2 },
        // Markdown-hostile chars (|, `, \n) in borderline term -> safely escaped in glossary_review.md
        {
          eng: 'Shadow `Blade` | Sect',
          rus_suggested: 'Секта Теневого | Клинка\n(черновик)',
          category: 'invalid_category_xyz' as unknown as 'system_and_terms',
          confidence: 0.72,
          context_snippet: 'Line 1 |\nLine 2 `quoted`',
        },
      ],
    });
    assert.equal(canonOut.committedTerms.length, 1);
    assert.equal(canonOut.committedTerms[0].eng, 'Jade Pavilion');
    assert.equal(canonOut.committedTerms[0].confidence, 1);
    assert.equal(canonOut.reviewTerms.length, 1);
    assert.equal(canonOut.reviewTerms[0].category, 'system_and_terms');
    const reviewContent = fs.readFileSync(canonOut.glossaryReviewPath!, 'utf-8');
    assert.ok(reviewContent.includes("Shadow 'Blade' \\| Sect"), 'Backticks and pipes must be escaped in glossary_review.md');

    // 2. All 5 Blind Stylist Rollback Guard invariants tested in one chapter
    const draftParas = [
      'Линь Сюань осмотрел 10 духовных камней и кивнул.', // p0: clean -> will be kept clean
      'В кошельке лежало ровно 250 духовных камней.', // p1: digit drop
      'Линь Сюань покинул Секту Каменных Демонов на рассвете.', // p2: canon term deletion
      '[Система: Уровень 4 открыт]', // p3: bracket imbalance
      'Ветер дул с севера, и трава тихо шелестела под ногами.', // p4: dash inflation
      'Ночной дождь тихо стучал по черепичной крыше старого двора.', // p5: >= 40 chars -> length bloat > 1.85x
    ];
    const hostileStyledParas = [
      'Линь Сюань оглядел 10 духовных камней и коротко кивнул.', // p0: valid polish
      'В кошельке лежало множество духовных камней.', // p1: dropped 250!
      'Герой покинул неизвестную обитель на рассвете.', // p2: erased Линь Сюань & Секта Каменных Демонов!
      '[Система: Уровень 4 открыт', // p3: missing closing bracket ]!
      'Ветер — холодный — резкий — порывистый — дул — с севера.', // p4: massive dash inflation!
      'Ночной дождь тихо стучал по черепичной крыше старого двора, и тут стилист внезапно выдумал целую сцену о далёких горах, забытых императорах и бесконечных реках, раздув объём абзаца более чем в три раза.', // p5: > 1.85x length explosion!
    ];
    const stylistRes = await dispatchStudioMcpTool(
      'studio_evaluate_stylist_pass',
      {
        novelId: novel.id,
        chapterId: 'ch-1',
        draftRusText: draftParas.join('\n\n'),
        styledRusText: hostileStyledParas.join('\n\n'),
      },
      { db }
    );
    assert.equal(stylistRes.ok, true);
    assert.equal(stylistRes.acceptedCount, 1, 'Only clean p0 should be accepted');
    assert.equal(stylistRes.rolledBackCount, 5, 'All 5 hostile paragraphs must roll back');
    const merged = String(stylistRes.mergedRusText);
    assert.ok(merged.includes('коротко кивнул'), 'Clean p0 polish preserved');
    assert.ok(merged.includes('250'), 'p1 digit restored');
    assert.ok(merged.includes('Секту Каменных Демонов'), 'p2 canon restored');
    assert.ok(merged.includes('[Система: Уровень 4 открыт]'), 'p3 bracket balance restored');

    // 3. Malformed stdio MCP JSON-RPC resilience (server must NOT crash on bad lines/methods/tools)
    const mcpResponses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const child = spawn(process.execPath, ['scripts/studio-mcp-server.ts'], {
        cwd: process.cwd(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const parsed: Array<Record<string, unknown>> = [];
      let buf = '';
      child.stdout.on('data', (chunk: Buffer | string) => {
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (line.trim()) parsed.push(JSON.parse(line));
        }
      });
      child.on('error', reject);
      child.on('close', () => resolve(parsed));

      child.stdin.write('{broken json line without closing brace\n');
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'unknown/method' })}\n`);
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'studio_does_not_exist', arguments: {} } })}\n`
      );
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' })}\n`);
      child.stdin.end();
    });

    assert.equal(mcpResponses.length, 4);
    assert.equal((mcpResponses[0].error as { code?: number })?.code, -32700, 'Broken JSON must yield -32700');
    assert.equal((mcpResponses[1].error as { code?: number })?.code, -32601, 'Unknown method must yield -32601');
    assert.equal((mcpResponses[2].result as { isError?: boolean })?.isError, true, 'Unknown tool must yield isError: true');
    assert.deepEqual(mcpResponses[3].result, {}, 'Server must remain alive and respond to subsequent ping');

    // 4. JobBroker error & abort resilience
    const failingBroker = new StudioPipelineJobBroker(db, {
      agyAgentRunner: async () => {
        throw new Error('agy binary not found in PATH');
      },
    });
    const failStart = failingBroker.startJob({
      novelId: novel.id,
      targetChapterIds: ['ch-1'],
      mode: 'full_5_phase',
      llmConfig: DEFAULT_LLM_PROVIDER_CONFIG,
    });
    assert.equal(failStart.ok, true);
    await new Promise((r) => setTimeout(r, 60));
    const failedJob = failingBroker.getJob(failStart.job.id);
    assert.equal(failedJob?.status, 'failed');
    assert.ok(failedJob?.errorText?.includes('agy binary not found'));

    let abortObserved = false;
    const cancelBroker = new StudioPipelineJobBroker(db, {
      agyAgentRunner: async (req) => {
        await new Promise<void>((resolve, reject) => {
          req.signal.addEventListener('abort', () => {
            abortObserved = true;
            reject(new Error('Aborted by user'));
          });
        });
      },
    });
    const cancelStart = cancelBroker.startJob({
      novelId: novel.id,
      targetChapterIds: ['ch-1'],
      mode: 'polish_external',
      llmConfig: DEFAULT_LLM_PROVIDER_CONFIG,
    });
    assert.equal(cancelStart.ok, true);
    await new Promise((r) => setTimeout(r, 25));
    const cancelRes = cancelBroker.cancelJob(cancelStart.job.id);
    assert.equal(cancelRes?.status, 'cancelled');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(abortObserved, true, 'cancelJob must trigger AbortSignal in agyAgentRunner');
    assert.equal(cancelBroker.getJob(cancelStart.job.id)?.status, 'cancelled');

    // 5. Security sanitizer adversarial config inputs
    const sanitizedHighWindow = sanitizeClientLlmConfig({
      provider: 'antigravity_agent',
      modelId: 'gemini-4-hydrogen-high',
      scoutModelId: 'invalid-injected-model; rm -rf /',
      workflowWindowSize: 999,
      agyExecutionMode: 'workflow_parallel',
    });
    assert.equal(sanitizedHighWindow.provider, 'antigravity_agent');
    assert.equal(sanitizedHighWindow.workflowWindowSize, 3, 'Out-of-range high window size must fall back safely to 3');
    assert.equal(
      sanitizedHighWindow.scoutModelId,
      DEFAULT_LLM_PROVIDER_CONFIG.scoutModelId,
      'Injected/disallowed model slug must fall back safely'
    );

    const sanitizedLowWindow = sanitizeClientLlmConfig({
      provider: 'antigravity_agent',
      modelId: 'gemini-4-hydrogen-high',
      workflowWindowSize: -10,
    });
    assert.equal(sanitizedLowWindow.workflowWindowSize, 3, 'Negative window size must fall back safely to 3');

    const sanitizedValidWindow = sanitizeClientLlmConfig({
      provider: 'antigravity_agent',
      modelId: 'gemini-4-hydrogen-high',
      workflowWindowSize: 4,
    });
    assert.equal(sanitizedValidWindow.workflowWindowSize, 4, 'Valid window size 4 must be preserved');

    const blockedLegacyProxy = sanitizeClientLlmConfig({
      provider: 'antigravity_cli',
      modelId: 'gemini-4-hydrogen-high',
    });
    assert.notEqual(
      blockedLegacyProxy.provider,
      'antigravity_cli',
      'Legacy Clause-6(b) raw proxy must be downgraded/blocked by default'
    );
  } finally {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Rulate Quality Polish: INTERNAL_DASH_CAP exempts split-dialogue & thought dashes, and QA linter catches Pass 1 calques & bureaucratic nominalizations', async () => {
  const { computeStylometricMetrics } = await import('./delta-diting.ts');
  const { runQaLinter, autoRepairRussianText } = await import('./qa-linter.ts');

  // 1. Clean dialogue-heavy scene with split-dialogue and thought-attribution dashes must yield 0 internal narrative dashes
  const dialogueRichScene = [
    '— Ты всерьёз думаешь, что за 15 духовных камней я очищу этот меч? — криво ухмыльнулся лавочник, покачав головой. — Парень, ты совсем страх потерял.',
    '— Не хотите? Как хотите, — бросил Линь Сюань, шагнув к двери. — Отнесу камни ученикам старейшины Чжао.',
    '«Попался на крючок», — подумал Линь Сюань и убрал руку со стола.',
    'За окном грянул грохот. Посуда посыпалась с полок.',
  ].join('\n\n');
  const stylo = computeStylometricMetrics(dialogueRichScene);
  assert.equal(
    stylo.internalDashPer100Words,
    0,
    `Split dialogue and thought attribution dashes must not count as AI narrative dashes (got ${stylo.internalDashPer100Words}%)`
  );

  // 2. Raw Pass 1 draft full of calques and bureaucratic nominalizations must be caught by runQaLinter and cleaned by autoRepairRussianText
  const rawCalqueDraft = [
    '— Ты считаешь, что я проведу для тебя очистку меча? — сказал он с горькой улыбкой, покачивая своей головой. — Ты не знаешь высоту неба и толщину земли.',
    'Линь Сюань в своём сердце холодно фыркнул. Он произвёл осмотр клинка ещё три дня назад.',
    'В данный момент времени его рука осуществила резкое движение, и он убрал свою руку со стола, заставив чашку начать процесс падения.',
  ].join('\n\n');

  const report = runQaLinter('', rawCalqueDraft, INITIAL_NOVELS[0].glossary, {
    glossaryMeta: INITIAL_NOVELS[0].glossaryMeta,
    enabledRuleIds: INITIAL_NOVELS[0].enabledRuleIds,
  });
  assert.equal(report.passed, false, 'Calque-heavy Pass 1 draft must not score 100/100');
  assert.ok(
    report.issues.some((i) => i.ruleId === 'MACHINE_CALQUES'),
    'Must flag uncovered Pass 1 calques'
  );
  assert.ok(
    report.issues.some((i) => i.ruleId === 'NOMINALIZATION_AND_INANIMATE_SUBJECT'),
    'Must flag bureaucratic nominalizations (проведу очистку, произвёл осмотр, осуществила резкое движение, начать процесс падения)'
  );

  const repaired = autoRepairRussianText(rawCalqueDraft, {
    glossary: INITIAL_NOVELS[0].glossary,
    glossaryMeta: INITIAL_NOVELS[0].glossaryMeta,
    enabledRuleIds: INITIAL_NOVELS[0].enabledRuleIds,
  });
  assert.ok(repaired.repairedText.includes('криво усмехнувшись'));
  assert.ok(repaired.repairedText.includes('про себя'));
  assert.ok(repaired.repairedText.includes('покачивая головой'));
  assert.ok(repaired.repairedText.includes('убрал руку'));
  assert.ok(repaired.repairedText.includes('В этот миг'));
  assert.ok(repaired.repairedText.includes('совсем не знаешь своего места'));
});


