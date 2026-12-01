import { NextRequest, NextResponse } from 'next/server';
import { verifyStudioApiRequest } from '@/lib/api-security';
import { getStudioSqliteDb } from '@/lib/sqlite-db-server';
import {
  auditTranslatedChapters,
  checkAgyCliAvailability,
  exportVerifiedChaptersToFolders,
  inspectNovelFolderStatus,
  resolveNovelFolderLayout,
  syncNovelWithFolders,
} from '@/lib/folder-sync-server';
import type { NovelFolderBinding } from '@/lib/pipeline-types';

export async function GET(req: NextRequest) {
  const auth = verifyStudioApiRequest(req, { requireMutationOrigin: false });
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error || 'Unauthorized' },
      { status: auth.status }
    );
  }

  try {
    const { searchParams } = new URL(req.url);
    const novelId = (searchParams.get('novelId') || '').trim();
    const db = getStudioSqliteDb();
    const { novels } = db.readAllNovels();
    const agyCli = checkAgyCliAvailability();

    if (novelId) {
      const novel = novels.find((n) => n.id === novelId);
      if (!novel) {
        return NextResponse.json(
          { ok: false, error: `Новелла "${novelId}" не найдена` },
          { status: 404 }
        );
      }
      const status = await inspectNovelFolderStatus(novel);
      return NextResponse.json({
        ok: true,
        agyCli,
        status,
      });
    }

    const statuses = await Promise.all(
      novels.map((novel) => inspectNovelFolderStatus(novel))
    );
    return NextResponse.json({
      ok: true,
      agyCli,
      statuses,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to inspect folders';
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = verifyStudioApiRequest(req);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error || 'Unauthorized' },
      { status: auth.status }
    );
  }

  try {
    let body: {
      action?: 'bind_folders' | 'sync' | 'audit_translated' | 'export_rus';
      novelId?: string;
      engDir?: string;
      rusDir?: string;
      exportDir?: string;
      quarantineDir?: string;
      backupDir?: string;
      targetChapterIds?: string[];
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return NextResponse.json(
        { ok: false, error: 'Некорректный JSON в теле запроса.' },
        { status: 400 }
      );
    }

    const action = body?.action;
    const novelId = (body?.novelId || '').trim();
    if (!action || !novelId) {
      return NextResponse.json(
        { ok: false, error: 'Ожидались action и novelId.' },
        { status: 400 }
      );
    }

    const db = getStudioSqliteDb();
    const { novels } = db.readAllNovels();
    const novelIdx = novels.findIndex((n) => n.id === novelId);
    if (novelIdx < 0) {
      return NextResponse.json(
        { ok: false, error: `Новелла "${novelId}" не найдена.` },
        { status: 404 }
      );
    }

    const overrideBinding: Partial<NovelFolderBinding> = {};
    if (typeof body.engDir === 'string') overrideBinding.engDir = body.engDir.trim();
    if (typeof body.rusDir === 'string') overrideBinding.rusDir = body.rusDir.trim();
    if (typeof body.exportDir === 'string') overrideBinding.exportDir = body.exportDir.trim();
    if (typeof body.quarantineDir === 'string') {
      overrideBinding.quarantineDir = body.quarantineDir.trim();
    }
    if (typeof body.backupDir === 'string') overrideBinding.backupDir = body.backupDir.trim();

    if (action === 'bind_folders') {
      const target = novels[novelIdx];
      const layout = resolveNovelFolderLayout(target, overrideBinding);
      const updatedNovel = {
        ...target,
        folderBinding: {
          engDir: layout.engDir,
          rusDir: layout.rusDir,
          exportDir: layout.exportDir,
          quarantineDir: layout.quarantineDir,
          backupDir: layout.backupDir,
          lastSyncedAt: target.folderBinding?.lastSyncedAt,
        },
      };
      const nextNovels = novels.map((n, idx) => (idx === novelIdx ? updatedNovel : n));
      db.writeAllNovels(nextNovels, { syncJsonMirror: true });
      const status = await inspectNovelFolderStatus(updatedNovel);
      return NextResponse.json({
        ok: true,
        novel: updatedNovel,
        status,
        agyCli: checkAgyCliAvailability(),
      });
    }

    if (action === 'sync') {
      const syncResult = await syncNovelWithFolders(db, novelId, overrideBinding);
      const status = await inspectNovelFolderStatus(syncResult.novel);
      return NextResponse.json({
        ok: true,
        novel: syncResult.novel,
        status,
        importedNewCount: syncResult.importedNewCount,
        updatedFromEngCount: syncResult.updatedFromEngCount,
        attachedExternalRusCount: syncResult.attachedExternalRusCount,
        skippedUnchangedCount: syncResult.skippedUnchangedCount,
        pendingChapterIds: syncResult.pendingChapterIds,
        agyCli: checkAgyCliAvailability(),
      });
    }

    if (action === 'audit_translated') {
      const target = novels[novelIdx];
      const audit = auditTranslatedChapters(target, body.targetChapterIds);
      return NextResponse.json({
        ok: true,
        audit,
      });
    }

    if (action === 'export_rus') {
      const target = novels[novelIdx];
      const exported = exportVerifiedChaptersToFolders(target, overrideBinding);
      const status = await inspectNovelFolderStatus(target, overrideBinding);
      return NextResponse.json({
        ok: true,
        exportedChaptersCount: exported.exportedChaptersCount,
        rusDir: exported.layout.rusDir,
        exportDir: exported.layout.exportDir,
        exportFilesCount: exported.exportFiles.length,
        status,
      });
    }

    return NextResponse.json({ ok: false, error: `Unknown folder action: ${action}` }, { status: 400 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Folder operation failed';
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
