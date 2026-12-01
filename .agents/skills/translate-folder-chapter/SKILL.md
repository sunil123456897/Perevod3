---
name: translate-folder-chapter
description: >-
  Autonomous web-novel chapter translation, external glossary repair, and literary polishing
  via the perevod3-studio MCP server and blind-stylist Source Firewall subagent.
---

# Протокол перевода и ремонта глав через `perevod3-studio` MCP

Используй этот протокол для работы с главами новеллы в SQLite и папках `ENG/` ↔ `RUS/` через MCP-сервер `perevod3-studio` (100% соответствие Google Antigravity ToS Clause 6).

## Поддерживаемые режимы (`mode`)

1. **`full_5_phase` / `retranslate_full`** — полный литературный перевод с нуля:
   1. Вызови `studio_get_chapter_packet({ novelId, chapterId, includeExistingRus: false })`.
   2. Если есть новые имена/термины, не покрытые `filteredGlossary`, оцени их (род `M`/`F`, перевод, `confidence`) и вызови `studio_commit_glossary_terms({ novelId, chapterNumber, terms })`. Термины с `confidence >= 0.85` (и известным родом для персонажей) сразу попадут в SQLite, спорные — в `glossary_review.md`.
   3. Выполни **Pass 1 (Draft)** строго 1:1 по абзацам (`anchoredEngText`), сохраняя все числа, системные рамки `---` / `[...]`, канон глоссария и голоса персонажей (`voicesBlock`).
   4. Проведи **Pass 2 (Surgical Critic)** по правилам TransRubric (Data-Only, проверка рода/местоимений, отсутствие пропусков) и вызови `studio_apply_mechanical_gate({ novelId, chapterId, titleRus, rusText })`. Если `passed === false` — точечно исправь дефектные абзацы `flawedParagraphIndices` (до 2 раундов).
   5. Для **Pass 3 (Source Firewall)** делегируй **только русский текст + темпоритм + срез глоссария (БЕЗ английского оригинала!)** субагенту `blind-stylist`, затем вызови `studio_evaluate_stylist_pass({ novelId, chapterId, draftRusText, styledRusText })`.
   6. Зафиксируй результат вызовом `studio_commit_verified_chapter({ novelId, chapterId, titleRus, rusText: mergedRusText, summary, summaryEng, engineUsed })`.

2. **`glossary_repair`** — починка терминов, глоссария и рода уже переведённой (внешней) главы БЕЗ переписывания хорошего текста:
   1. Вызови `studio_get_chapter_packet({ novelId, chapterId, includeExistingRus: true })`.
   2. Извлеки и зафиксируй недостающие канонические термины через `studio_commit_glossary_terms`.
   3. Вызови `studio_apply_mechanical_gate` на `existingRusText`.
   4. Исправь **только** абзацы с нарушениями `GLOSSARY_CANON_VIOLATION`, `CHARACTER_GENDER_MISMATCH`, `POLITENESS_REGISTER_SHIFT` или критической типографикой, максимально сохраняя исходный авторский перевод в остальных абзацах.
   5. **Пропусти Pass 3 (`blind-stylist`)**, чтобы не менять стиль внешнего перевода без запроса.
   6. Вызови `studio_commit_verified_chapter` (инструмент автоматически сделает неизменяемый бэкап в `RUS_BACKUP_ORIGINAL/`).

3. **`polish_external`** — дошлифовка и вычитка внешнего перевода (Pass 2 Критик + Mechanical Gate + Pass 3 Слепой Стилист):
   1. Вызови `studio_get_chapter_packet({ novelId, chapterId, includeExistingRus: true })`.
   2. Сверь `existingRusText` с `anchoredEngText`, исправь пропуски, ошибки рода, глоссария и чисел, прогони `studio_apply_mechanical_gate` до `passed === true`.
   3. Передай очищенный русский текст субагенту `blind-stylist` (без английского оригинала), прогони `studio_evaluate_stylist_pass`.
   4. Вызови `studio_commit_verified_chapter` (с авто-бэкапом в `RUS_BACKUP_ORIGINAL/`).

## Обязательные правила типографики (10/10)
- Прямая речь начинается строго с `— ` (длинное тире + пробел). Запрещены `: —` и `, — [А-ЯЁ]` внутри повествования.
- Мысли и названия техник — в кавычках-ёлочках `«...»`.
- Заголовок в формате `Глава N. Название` (без точки в конце, если это не многоточие `...`).
- Заикание — строго через дефис (`С-старшая`), никогда через длинное тире.
