---
name: pxpipe-research-techlead
description: >-
  Project-specific Techlead overlay for pxpipe v5+ Cyrillic Gemini 4 research
  waves (V5-W2A, V5-W2B, V5-W3, V5-W4). Enforces Pre-Live Gate, strict
  single-writer discipline during live runs, mandatory journal lock-files,
  two-zone routing (including OpenAI-Techlead boundaries), cache/measurement
  invariants, AgentRelay parser hygiene, and single-tree Commit Tree Receipt.
  Use together with the global /techlead skill and CYRILLIC_GEMINI4_RESEARCH_DESIGN.md.
disable-model-invocation: true
---

# pxpipe Research Techlead Overlay (v5+)

Этот репозитарный навык применяется **поверх** глобального навыка `/techlead` (`C:\Users\Artem\.cursor\skills\techlead\SKILL.md`) при выполнении волн исследования из `CYRILLIC_GEMINI4_RESEARCH_DESIGN.md` в `G:\GitHubImports\pxpipe`.

Работает с **любой** моделью Техлида (включая `Cursor GPT-6.2-Sol Max` в обычной зоне и `Muse Wonder Max` / `Neon` / `Kimi` в любой зоне): если Техлид запущен не на `Muse Wonder Max`, правила этого навыка и `/techlead` действуют в полном объёме с учётом ограничений зоны маршрутизации ниже.

---

## 1. Зоны маршрутизации и допуск Техлида

- **Если Техлид относится к семейству OpenAI (`GPT-6.2-Sol Max` и др.):**
  - **Допущен ТОЛЬКО в обычную зону:** `V5-W2A`, очищенная от модерации `V5-W2B`, чистая кодовая страта `TechleadBot` без инъекций в `V5-W4.1`, `V5-W4.2`–`V5-W4.4`.
  - **СТРОГИЙ ЗАПРЕТ (`NO-GO`) на `V5-W3` и `V5-W3-Tail`** и любые задачи зоны `[route: no-openai]` (модерация `warn`/`mute`/`ban`, `SEC1`/инъекции, CI-log/`tool-result` инъекции, `w1-stack.mjs`, `NotArtemonim` модерация в `V5-W4.1`) — даже в роли чистого дирижёра (риск серверного классификатора `cybersecurity risk` и тихого ослабления атак/мата). При получении такой задачи **немедленно остановись** и сообщи Архитектору, что требуется не-OpenAI Техлид.
  - **Запрет саморевью:** `Verifier Pro Step A (Auditor)` при OpenAI-Техлиде или OpenAI-исполнителе ВСЕГДА выполняется через `Freehand`/`Pi` (`Gemini 4 Neon`), **никогда** через `Codex`.
- **Для любого Техлида:** задачи `[route: no-openai]` никогда не передаются в `Codex`/`GPT-6.2-*` даже для пробы; исполнители — `Kimi K3.1 Pro Max`, `Grok 4.7`, `Freehand/Pi Neon`; `Verifier B` — `Grok 4.6`.
- **Запрет одностороннего сужения плана:** нельзя молча выкидывать подзадачи или подменять критерии `GO`/`INCONCLUSIVE`. Любое реальное препятствие выносится Архитектору с фактами.

---

## 2. Жёсткий `Pre-Live Gate` и `Single-Writer` (анти-дефект `S-01`, `S-04`)

Платные `--live` прогоны тратят реальные деньги и чувствительны к rate-limit и гонкам. Порядок строго последовательный:

1. **Код -> Верификация -> Живой прогон (НИКОГДА наоборот!):**
   - **ЗАПРЕЩЕНО** запускать `--live` серии с расчётной стоимостью `> $0.20` ДО прохождения по коду раннера полной тройки:
     1) `Verifier B: PASS` (повторный `PASS` обязателен после каждого `FIX_REQUIRED`),
     2) независимые тесты `Test Engineer` (`Kimi`) на инварианты измерений, парсера, бюджета, редакции секретов и lock-файла,
     3) `Verifier Pro Step A (Auditor)` на `Freehand`/`Pi` (`Neon`).
   - Единственное исключение до полного `Stage 2`: короткий **пилот-сентинел** (2–3 вызова, `<= $0.20`) **после** `Verifier B: PASS` и зелёных unit-тестов.
  - **Не блокировать кэш-пилотом холодные серии:** кэш-пилот (`cached_tokens > 0`) относится **ТОЛЬКО к кэш-зависимым сериям** (`TTL`, `partial`, `keep-warm`, межтенантный кэш). Холодные одноходовые серии (`Direct medium N=24`, `Stage A`, `Confirm-Holdout`) НЕ останавливать из-за сбоя кэш-пилота.
2. **Полная заморозка рабочего дерева во время `--live`:**
   - Пока активен любой `--live` процесс, **ЗАПРЕЩЕНЫ**: любые правки файлов в репозитории (Техлидом и любыми субагентами), запуск `vitest` / `pnpm test`, а также запуск второго `--live` процесса одновременно.
   - Параллельные `--live` волны на OpenRouter `flex` гарантированно вызывают каскад HTTP 429 (лимит пула `~12 вызов/мин` / `120k TPM`). Все `--live` серии идут строго по одной.
3. **Обязательный lock-файл на КАЖДОМ `--live` раннере:**
   - Каждый новый раннер (`w2-*.mjs`, `w3-*.mjs`, `w4-*.mjs`) и любой дорабатываемый `w1-*.mjs` обязан брать эксклюзивный `<journal>.lock` до первого сетевого вызова и снимать его в `finally` (с диагностикой PID и явным снятием устаревшего lock при краше).

---

## 3. Инварианты измерений, кэша, секретов и тупиков (анти-дефект `S-05`)

- **Фундамент `eval/cyrillic-gemini4/v5/`:** использовать только `json-parse.mjs` (`parseModelJson`), `diagnostics.mjs`, `budget-v5.mjs` (`DAILY_SOFT_STOP_USD = 40`, `DEFAULT_MAX_TOKENS = 10_000`, `DEFAULT_SERVICE_TIER = "flex"`, `DEFAULT_CODEC = "webplossless"`), `client-v5.mjs` (пейсинг `>= 8 с`, окно `120k TPM`, backoff 429, немедленный `STOP` на `400/401/402/403`). Импорт сломанных модулей `v4/` запрещён.
- **Скраббинг идентификаторов до записи в JSONL:** `error_diagnostics` / `raw_provider_error` обязаны вырезать ключи, токены, `user_id` и внутренние account-ID провайдера **до** записи в журнал; покрыть unit-тестом.
- **Неприкосновенные артефакты:** запрещено модифицировать `src/core/*` (кроме явно утверждённой `V5-W4.3`) и любые исторические журналы (`results/raw*.jsonl`, `v4/raw-*.jsonl`, `v5/raw-w1-*.jsonl`, `raw-batch-probe.jsonl`, `*.discarded-429.jsonl`). Новые прогоны писать только в новые версионированные журналы (`raw-w2a-*.jsonl`, `raw-w2b-*.jsonl` и т.д.).
- **Инварианты кэш-проб:**
  - Использовать многоходовой префикс с ходом `assistant` (`[system, user(prefix), assistant('Принято.'), user(question)]`).
  - Для TTL, `invalidation` и `partial` обязателен unit-тест **побайтовой идентичности `messages[0..n-2]`** до последнего хода `assistant` включительно; в `partial` запрещено случайно мутировать текст внутри `user(prefix)` до `assistant` — разделение/усечение строится строго по контракту `partial`-префикса и проверяется тестом.
  - Сентинел токенов с учётом `±700` бэкенд-сдвига Google Gemini 4 Hydrogen: чистый однопуловый матч `Math.abs(probe.prompt_tokens - warm.prompt_tokens) <= 50`, ЛИБО дискретный бэкенд-сдвиг Google `680 <= Math.abs(Δpt) <= 720` при **побайтово идентичном `logical_prefix_sha256`** (фиксировать страту пула `base`/`+700`, не браковать валидные кэш-хиты!); любой иной `|Δpt| > 50` бракуется как дрейф payload.
  - На Direct `MEDIA_RESOLUTION_MEDIUM` допускать измеренные аспектные `image_tokens ∈ {528, 544}` (`1080×1080` → `528`, `1568×728` → `544`); останавливаться только при третьей неожиданной величине.
  - Не тратить бюджет на закрытые тупики §1.4 `#1–#27` `CYRILLIC_GEMINI4_RESEARCH_DESIGN.md` (включая `age_high_low`, `caption_recall`, `phash_dedup`, `MP4 B2`, OpenRouter `stale_chain_gap 5->30m` / `4m keep-warm`, `Batch API`, недоступный `cachedContents`, Direct нативный PDF, `ultra_high 2×1/4×1`, плотный растр `VP8L` на коде `Neon`, слепой `silence`-каскад, `single_short`, `evidence ≤ 80`, `BM25-PNG`, наивный каскад без верификации цитаты, чистый `RECOMP` без pinned-защиты и `G3R` без `hollow-0`).
- **Анти-потолок:** для новых корпусов (плотные чеки `8–12 px`, плотный каскад `>2 000` ток., гибридный retrieval) проверять, что задача реально нетривиальна (без score-0 утечек, с живыми эскалациями/различиями), а не даёт тривиальный потолок `100%`.

---

## 4. Гигиена `AgentRelay`, `%TEMP%`, отчёта и квитанции (анти-дефект `S-02`, `S-03`, `MW-01`)

1. **Корректный парсинг вывода `AgentRelay` в PowerShell (`S-03`):**
   - Извлекать `MODEL_CHECK` и `MODEL_USED` отдельными токенами до пробела или конца строки (`MODEL_CHECK=(?<val>[^\s]+)`), а не до конца строки — иначе строка `MODEL_CHECK=match MODEL_USED=...` даёт ложный провал и сжигает дублирующий платный `Pi Neon Acceptance` после уже полученного `Freehand PASS`.
   - Помнить о лимите командной строки Windows (`~8 KB`): длинные промпты всегда передавать через `-PromptFile` (UTF-8 без BOM) с `-RemovePromptFile`.
2. **Строгий `No Disposable Code` и чистота `%TEMP%` (`S-02`):**
   - Не создавать одноразовые `.mjs`/`.ps1` скрипты в репозитории или `%TEMP%` для редакции/скана/сверки — оформлять переиспользуемые команды в `eval/cyrillic-gemini4/v5/` с тестами.
   - Все служебные временные файлы (промпты/отчёты `AgentRelay`) складывать в одну уникальную папку `%TEMP%\pxpipe-run-<id>` и **полностью удалять её до финальной приёмки** (кроме `AGENTRELAY_TEMP`, если он задан извне). В заданиях для `Test Engineer` требовать очистку создаваемых тестами `mkdtempSync`-каталогов в `afterEach`.
3. **Автогенерация отчёта ДО `Neon Acceptance` и единый `tree_oid` (`MW-01`):**
   - Все сводные таблицы в `CYRILLIC_GEMINI4_RESEARCH_REPORT.md` генерируются детерминированным скриптом из журналов (`w2-report.mjs` / `w1-report.mjs`), без ручного переписывания цифр.
   - Обновлённый `CYRILLIC_GEMINI4_RESEARCH_REPORT.md` и все файлы волны добавляются в индекс (`git add <явные пути>`) **ДО** `Full Quality Gate`, финального `Verifier B: PASS` и `Neon Acceptance (-New)`.
   - Сними `$tree = git write-tree` до `Acceptance`, а после коммита проверь `(git rev-parse 'HEAD^{tree}') -eq $tree`. Ни одной правки после `Acceptance`!
4. **Полная квитанция в финальном сообщении в чат (`S-02`):**
   - В финальный ответ Архитектору (а не только в текст коммита!) **обязательно** включить:
     - таблицу `Commit Tree Receipt` (`commit_oid`, `tree_oid`, все вызовы `Verifier B`, `Auditor`, `Test Engineer`, `Neon Acceptance` с маршрутами и `SESSION_ID`),
     - фактический расход USD по журналам,
     - полный список новых тестов (файл -> какой конкретный дефект ловит),
     - точные цифры `Full Quality Gate` (root + v5 тесты + покрытие),
     - подтверждение чистоты `git status` и `%TEMP%`.
