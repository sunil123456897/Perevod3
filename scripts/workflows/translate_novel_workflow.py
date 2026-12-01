"""
Antigravity Dynamic Workflow (/run-workflow) for Autonomous Web-Novel Translation Studio (Perevod3).

Usage in Antigravity App or CLI:
  /run-workflow Run scripts/workflows/translate_novel_workflow.py with args {
    "novel": "my-novel",
    "job_mode": "full_5_phase",
    "window_size": 3,
    "scout_model": "flash",
    "draft_model": "inherit",
    "stylist_model": "pro"
  }

Architecture (100% Clause 6 ToS-compliant, Dec 1, 2026):
  Phase 1: Discover & Arc Pre-Scout -> locks shared canon glossary (>= 0.85 SQLite, < 0.85 glossary_review.md)
  Phase 2: Windowed parallel() Pass 1 + Pass 2 Critic + MCP Mechanical Gate (fault-isolated per chapter)
  Phase 3: Parallel Blind Literary Stylist (type_name="blind-stylist") -> true Source Firewall (no ENG source!)
  Phase 4: Deterministic 5-invariant G_surf rollback + SQLite OCC commit + RUS/ & EXPORT/ (or QUARANTINE/)
"""

# Note: `phase`, `log`, `agent`, `parallel`, `pipeline`, and `args` are injected
# into the script namespace by Google Antigravity's Dynamic Workflows runtime.

cfg = args if isinstance(args, dict) else {}
novel_id = str(cfg.get("novel") or cfg.get("novelId") or "").strip()
eng_dir = str(cfg.get("eng_dir") or cfg.get("engDir") or "").strip()
rus_dir = str(cfg.get("rus_dir") or cfg.get("rusDir") or "").strip()
job_mode = str(cfg.get("job_mode") or cfg.get("mode") or "full_5_phase").strip()
window_size = max(1, min(5, int(cfg.get("window_size") or 3)))
execution_mode = str(cfg.get("execution_mode") or "workflow_parallel").strip()
max_chapters = int(cfg.get("max_chapters") or 0)
explicit_chapter_ids = cfg.get("chapter_ids") or cfg.get("targetChapterIds") or []

# Dynamic Workflows `model` tiers map cleanly from user-selected stage models
scout_tier = str(cfg.get("scout_model") or "flash").strip()
draft_tier = str(cfg.get("draft_model") or "inherit").strip()
stylist_tier = str(cfg.get("stylist_model") or "inherit").strip()

# Stage model labels passed into prompts for audit logging
stage_labels = cfg.get("stage_models") if isinstance(cfg.get("stage_models"), dict) else {}

if not novel_id:
    raise ValueError("Missing required workflow arg: 'novel' (novelId slug in SQLite).")

phase("Discover & Sync Folders")

discover_prompt = f"""
Use the `perevod3-studio` MCP server to prepare chapters for novel `{novel_id}` (mode: `{job_mode}`).
1. If `{eng_dir}` or `{rus_dir}` is non-empty, call `studio_sync_eng_folder` with novelId=`{novel_id}`, engDir=`{eng_dir}`, rusDir=`{rus_dir}`. Otherwise call `studio_sync_eng_folder` with novelId=`{novel_id}`.
2. If explicit chapter IDs were requested: {explicit_chapter_ids}, use those chapter IDs.
   Else if mode is `glossary_repair` or `polish_external`, call `studio_audit_translated_chapters` for `{novel_id}` and pick the chapter IDs that need repair (`glossaryIssueChapterIds` for `glossary_repair`, or union of `glossaryIssueChapterIds` + `qualityIssueChapterIds` for `polish_external`).
   Else use `pendingChapterIds` from `studio_sync_eng_folder`.
3. Return ONLY the JSON matching the schema.
""".strip()

discover_res = await agent(
    discover_prompt,
    schema={
        "type": "object",
        "properties": {
            "chapterIds": {"type": "array", "items": {"type": "string"}},
            "summary": {"type": "string"},
        },
        "required": ["chapterIds", "summary"],
    },
    role="Discover & Sync ENG/RUS",
    model=scout_tier,
)

target_ids = list(discover_res.get("chapterIds") or [])
if max_chapters > 0:
    target_ids = target_ids[:max_chapters]

log(f"Discover: {discover_res.get('summary', '')} -> {len(target_ids)} chapters queued.")

if not target_ids:
    log("No chapters require processing. Workflow finished cleanly.")
else:
    # Phase 1: Arc Pre-Scout locks canon terms BEFORE parallel translation starts
    phase("Arc Pre-Scout & Auto-Canon")
    scout_res = await agent(
        f"""
Run Arc Pre-Scout for novel `{novel_id}` across chapters {target_ids}:
1. Call `studio_get_arc_scout_bundle` with novelId=`{novel_id}` and chapterIds={target_ids}.
2. For all legitimate proper nouns, realms, sects, techniques, artifacts, and character names, determine canonical Russian translations, categories, grammatical gender (M/F for characters), and confidence (0.0-1.0).
3. Call `studio_commit_glossary_terms` (confidenceThreshold=0.85) so confident terms lock into SQLite and borderline terms log into `glossary_review.md`.
4. Return a short summary JSON.
""".strip(),
        schema={
            "type": "object",
            "properties": {
                "committedCount": {"type": "number"},
                "reviewCount": {"type": "number"},
                "note": {"type": "string"},
            },
            "required": ["committedCount", "reviewCount", "note"],
        },
        role="Arc Pre-Scout",
        model=scout_tier,
    )
    log(
        f"Arc Pre-Scout: +{scout_res.get('committedCount', 0)} canon committed, "
        f"{scout_res.get('reviewCount', 0)} logged to glossary_review.md."
    )

    effective_window = 1 if execution_mode == "sequential_agent" else window_size
    batches = [
        target_ids[i : i + effective_window]
        for i in range(0, len(target_ids), effective_window)
    ]

    verified_total = 0
    quarantined_total = 0
    error_total = 0

    for batch_idx, batch_ids in enumerate(batches, start=1):
        phase(f"Batch {batch_idx}/{len(batches)}: Draft, Critic & Mechanical Gate")

        def run_draft_critic(ch_id):
            include_existing = job_mode in ("glossary_repair", "polish_external")
            return agent(
                f"""
Process chapter `{ch_id}` of novel `{novel_id}` in mode `{job_mode}` (models note: {stage_labels}).
Follow `.agents/skills/translate-folder-chapter/SKILL.md`:
1. Call `studio_get_chapter_packet` with novelId=`{novel_id}`, chapterId=`{ch_id}`, includeExistingRus={str(include_existing).lower()}.
2. Produce the cleaned Russian text according to mode `{job_mode}`:
   - `full_5_phase` / `retranslate_full`: full 1:1 translation + Pass 2 bilingual critic audit.
   - `glossary_repair`: preserve existing Russian prose and fix ONLY glossary canon, declension, gender mismatches, and critical typography defects.
   - `polish_external`: fix omissions, gender, glossary, numbers, and calques on top of `existingRusText`.
3. Call `studio_apply_mechanical_gate` and repair any `flawedParagraphIndices` (up to 2 rounds).
4. NEVER raise an unhandled exception — if anything fails, return status="error" with `error` message.
5. Return ONLY JSON matching the schema (include `pacingMode` and `glossarySliceText` for the Blind Stylist).
""".strip(),
                schema={
                    "type": "object",
                    "properties": {
                        "chapterId": {"type": "string"},
                        "status": {"type": "string", "enum": ["ready_for_stylist", "ready_for_commit", "error"]},
                        "titleRus": {"type": "string"},
                        "draftRusText": {"type": "string"},
                        "summary": {"type": "string"},
                        "summaryEng": {"type": "string"},
                        "pacingMode": {"type": "string"},
                        "glossarySliceText": {"type": "string"},
                        "error": {"type": "string"},
                    },
                    "required": ["chapterId", "status", "titleRus", "draftRusText"],
                },
                role=f"Ch {ch_id} ({job_mode})",
                model=draft_tier,
            )

        if len(batch_ids) > 1:
            draft_results = await parallel(batch_ids, run_draft_critic)
        else:
            draft_results = await pipeline(batch_ids, run_draft_critic)

        # Phase 3: Native Source-Firewall Blind Stylist (skipped for glossary_repair)
        styled_map = {}
        stylist_candidates = [
            r
            for r in draft_results
            if r.get("status") == "ready_for_stylist"
            and job_mode != "glossary_repair"
            and str(r.get("draftRusText") or "").strip()
        ]

        if stylist_candidates:
            phase(f"Batch {batch_idx}/{len(batches)}: Blind Stylist (Source Firewall)")

            def run_blind_stylist(item):
                ch_id = item["chapterId"]
                # TRUE SOURCE FIREWALL: Pass ONLY Russian text + pacing + glossary slice (NEVER English source!)
                return agent(
                    f"""
Отредактируй русский текст главы ({ch_id}) по 6 законам Норы Галь, строго сохраняя количество абзацев 1:1, системные рамки `---`/`[...]`, все числа, род персонажей и канонические термины.
Темпоритм сцены: {item.get('pacingMode') or 'exposition_lore'}
Канонические термины главы (не стирать и не переименовывать):
{item.get('glossarySliceText') or '(нет)'}

Русский черновик:
{item.get('draftRusText') or ''}
""".strip(),
                    schema={
                        "type": "object",
                        "properties": {
                            "chapterId": {"type": "string"},
                            "styledRusText": {"type": "string"},
                        },
                        "required": ["chapterId", "styledRusText"],
                    },
                    role=f"Blind Stylist {ch_id}",
                    type_name="blind-stylist",
                    model=stylist_tier,
                )

            if len(stylist_candidates) > 1:
                stylist_outputs = await parallel(stylist_candidates, run_blind_stylist)
            else:
                stylist_outputs = await pipeline(stylist_candidates, run_blind_stylist)

            for s_out in stylist_outputs:
                styled_map[s_out["chapterId"]] = s_out.get("styledRusText") or ""

        # Phase 4: Deterministic 5-invariant G_surf Rollback + SQLite Commit + RUS/ & EXPORT/
        phase(f"Batch {batch_idx}/{len(batches)}: Verify, Rollback & Export")

        def run_commit(item):
            ch_id = item["chapterId"]
            if item.get("status") == "error" or not str(item.get("draftRusText") or "").strip():
                return agent(
                    f"Return the failure record as JSON for chapter {ch_id}: {item.get('error') or 'Empty draft'}.",
                    schema={
                        "type": "object",
                        "properties": {
                            "chapterId": {"type": "string"},
                            "status": {"type": "string"},
                            "message": {"type": "string"},
                        },
                        "required": ["chapterId", "status", "message"],
                    },
                    role=f"Error {ch_id}",
                    model=scout_tier,
                )

            styled_text = styled_map.get(ch_id, "")
            return agent(
                f"""
Finalize and commit chapter `{ch_id}` of novel `{novel_id}` using `perevod3-studio` MCP:
1. If `styled_text` below is non-empty, call `studio_evaluate_stylist_pass` with novelId=`{novel_id}`, chapterId=`{ch_id}`, draftRusText and styledRusText, and use `mergedRusText` as the final Russian text. Otherwise use `draftRusText`.
2. Call `studio_commit_verified_chapter` with:
   - novelId=`{novel_id}`, chapterId=`{ch_id}`
   - titleRus=`{item.get('titleRus') or ''}`
   - rusText=<final Russian text>
   - summary=`{item.get('summary') or ''}`
   - summaryEng=`{item.get('summaryEng') or ''}`
   - engineUsed=`antigravity-workflow:{job_mode}`
   - engDir=`{eng_dir}`, rusDir=`{rus_dir}`
3. Return ONLY JSON with status (`verified` | `quarantined` | `error`) and short message.

--- DRAFT RUS ---
{item.get('draftRusText') or ''}

--- STYLED RUS ---
{styled_text}
""".strip(),
                schema={
                    "type": "object",
                    "properties": {
                        "chapterId": {"type": "string"},
                        "status": {"type": "string"},
                        "message": {"type": "string"},
                    },
                    "required": ["chapterId", "status", "message"],
                },
                role=f"Commit {ch_id}",
                model=scout_tier,
            )

        commit_results = await pipeline(draft_results, run_commit)
        for c_res in commit_results:
            st = str(c_res.get("status") or "error").lower()
            if st == "verified":
                verified_total += 1
            elif st == "quarantined":
                quarantined_total += 1
            else:
                error_total += 1
            log(f"[{st.upper()}] {c_res.get('chapterId')}: {c_res.get('message', '')}")

    log(
        f"Workflow complete ({job_mode}): verified={verified_total}, "
        f"quarantined={quarantined_total}, errors={error_total}."
    )
