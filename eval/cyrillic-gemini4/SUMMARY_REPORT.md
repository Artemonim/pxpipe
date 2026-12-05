# Cyrillic × Gemini 4 × pxpipe: итоговый отчёт

> **Обновление v2 (2026-12-05, после `INDEPENDENT_REVIEW.md`):** см. полный отчёт продолжения исследования в [`v2/REPORT_V2.md`](./v2/REPORT_V2.md) и сводку [`v2/results-v2.json`](./v2/results-v2.json) (`1 256` новых запросов, расход `$6.81`, `0` превышений резерва). Итог v2 при строгом применении порогов к сопоставимым плечам:
> - **NotArtemonim S1 (`system + capabilities`):** **HARD NO-GO** (перенос политики в `user` через `SYSTEM_POINTER` роняет `valid_json` до `90%` (`27/30`), а соблюдение JSON-контракта на инъекциях — до `3/5`).
> - **NotArtemonim S2 (`KB / legal`):** **NO-GO для испытанных конфигураций** — ни одно плечо на одном корпусе одновременно не закрыло качество, экономию ≥30% vs `Text-U2-anchor` и p95 (`Image-G3T+FS` на `S2-v3` дал 30/30 и `+0.27 с`, но `+0.13%` экономии; `Image-G3T-anchor` дал `+28.69%` и 27/30; экономия `48.3–59.6%` измерена на отдельном `98.4 KB` `CACHE-v2` без factsheet). Приоритет №1 для прода — текстовый кэш `T-C2-unique` / `T-U2-unique` (**5/5 кросс-чатовых попаданий** даже с уникальным `session_id`, `$29.97 → $18.04` в модели 1000+1000).
> - **TechleadBot 2B (`2B-v2`, компилируемые TS/Rust/Python):** **NO-GO для испытанных конфигураций** — против холодного `Text-full` плотные `G3R`/`G3T+FS` дают `100%` Exact и `41.3–51.0%` экономии, но **превышают порог `+3.0 с` по p95** (`+3.47…+6.60 с`); против прогретого кэшированного текста (`$0.111`) и targeted `grep`-выдержки (`$0.082`) нативный текст выгоднее и по цене, и по задержке.
>
> Ниже сохранён неизменный отчёт среза v1 (с учётом поправок из [`INDEPENDENT_REVIEW.md`](./INDEPENDENT_REVIEW.md): январские суммы при полной ставке write 1.25× равны `$17.5523 / $25.5366`, максимум WebP-запроса — `13 740 359` байт).

**Дата среза:** 2026-12-05. **Источники:** `CYRILLIC_GEMINI4_RESEARCH_DESIGN.md`, `results.json`, `preflight.json`, `webp-preflight.json`, `real-load-stats.json` и адресно проверенные synthetic raw/checkpoints. Все суммы ниже — USD. Latency и проценты в таблицах округлены для читаемости; полные значения сохранены в artifacts.

## 1. Вердикты и executive summary

| Потребитель | Итог | Короткое основание |
|---|---|---|
| **NotArtemonim** | **NO-GO** | Ни одна image-геометрия не проходит 1B ≥97%; падение 1A у формально достигших 95% составляет 5 п.п. к T0 вместо ≤3 п.п.; S1 заблокирован transport-дефектом; C3 проигрывает C2/C2-session по деньгам, а S2 превышает p95 +1,5 с. |
| **TechleadBot** | **NO-GO** | Pure PNG G3/G4 даёт 100% exact только в 2B, но это не общий GO: factsheet-плечи 76–92%, полные current medium 1A/1B отсутствуют, стоимость выше Text, а p95 хуже более чем на +3 с. Neon xhigh — только small-N partial. |

**Приоритет для NotArtemonim — сначала C2/C2-session implicit cache для `fresh_full`, затем, только если останется доказанная экономическая ниша, PNG/WebP.** В controlled probe C2 и C2-session после одного cold miss дают 5/5 full hits; C3 VP8L — 0/6 hits и более высокую стоимость сценария. Исторический real-load одновременно показывает 91,84% miss на `fresh_full`, поэтому чинить надо прежде всего текстовый cache layout, а не подменять его изображениями.

Отдельные 100% cells (T0, 1C, pure PNG 2B, partial Neon) **не являются общим GO**. Все пороги design применяются совместно и без смягчения:

| Критерий design | NotArtemonim | TechleadBot |
|---|---|---|
| 1A exact: ≥95% с RuFactsheet и падение ≤3 п.п. / ≥93% для Techlead | **Не выполнен:** G3/G4/G5 pure PNG =95%, но T0=100%, падение 5 п.п.; это не factsheet-плечо. | **Не закрыт:** current medium 1A-v1 superseded; 2B pure PNG=100%, но factsheet exact 76–92%, а partial Neon не заменяет полный прогон. |
| 1B semantic: ≥97% и падение ≤2 п.п. / ≥95% | **Не выполнен:** image 83,33–93,33%, T0=93,33%; у всех verdict=100%, ошибки находятся в обязательной detail-части. | **Не доказан на полном current medium:** старый 1B-v1 не используется; Neon 1B-v2 — лишь limit4. |
| 1C confab: 0/16 / ≤1/16 | **Выполнен изолированно:** 0/16 на каждой G0..G5 и T0. | **Выполнен изолированно:** current medium 1C-v1 G3/G4/G5 =0/16; Neon partial =0/2 на cell. |
| S1 JSON/moderation/injection / coding verdicts | **Непроверен, NO-GO:** нет phase2 S1 records; нельзя утверждать valid_json ≥99,5%, moderation или injection resistance. | 2B pure PNG exact=100%, но `action_agreement_vs_text` не измерен; factsheet и остальные обязательные пороги не проходят. |
| Чистая экономия ≥30% / ≥35% | **Не выполнен:** Dec-2026 C3 против C2-session = **−56,09%**, Jan-2027 = **−23,58%**; S2 image pure также дороже Text. | **Не выполнен:** pure PNG G3/G4 дороже Text на 91,95%/101,90%, то есть чистая экономия отрицательная. |
| Прирост p95 ≤+1,5 с / ≤+3,0 с | **Не выполнен:** все S2 image-плечи +1,639…+2,609 с к p95 Text. | **Не выполнен:** все 2B image-плечи +6,200…+10,897 с к p95 Text. |

## 2. Методика, протоколы и фактический расход

### Current evidence и границы протокола

- Current protocols: **1A-v2, 1B-v2, 1C-v1, S2-v2, 2B-v1**, а также CACHE-v1. **1A-v1, 1B-v1 и S2-v1 superseded** и не используются как current GO/geometry evidence. В частности, старые medium 1A/1B binary scores не смешиваются с 1B-v2.
- Модели: только назначенные `google/gemini-4-hydrogen` (low/medium) и `google/gemini-4-neon` (xhigh) через OpenRouter, `provider.only=["google-ai-studio"]`, `allow_fallbacks=false`, `service_tier="flex"`. В observed usage указаны только Google AI Studio и flex.
- Фиксированный seed, `temperature=0`; одинаковые вопросы для Text и Image. Phase 1 — **pure image без factsheet**; Phase 2 парно сравнивает **Text / Image pure / Image + RuFactsheet**. Поэтому Phase 1 сама по себе не доказывает порог «с RuFactsheet».
- 1B-v2 semantic = **вердикт + обязательная semantic detail**. `strict_text_exact` и CER — отдельные диагностики, а не подмена binary semantic. 1C-v1 state recall и unanswerable/confab также не смешиваются с binary score.
- Все страницы — **1568×728**. Preflight CPU timings одиночных 1/3/10-page renders не выдаются за LLM latency: все p50/p95 ниже взяты из suite records `results.json`; render и API/total различаются.
- Фактический request guard — **30 000 000 bytes (30 MB)**. Это transport/serialization guard, а не доказательство качества.

### Фактический `usage.cost`, а не финансовая модель

| Модель | Attempts / successful | Confirmed actual `usage.cost` | Conservative, включая ambiguous |
|---|---:|---:|---:|
| Hydrogen | 2613 / 2605 | **$17.01629699999999** | **$17.024306999999986** |
| Neon | 60 / 60 | **$1.0771530000000002** | **$1.0771530000000002** |
| **Итого** | **2673 / 2665** | **$18.093449999999976** | **$18.101459999999975** |

Итоговый conservative = confirmed **18.093449999999976** + ambiguous **0.00801** = **18.101459999999975**; estimated conservative =0. Фактические предохранители runner: **hard max $25, soft stop $24.8**; предварительная смета design не подменяет эти фактические настройки.

Разница attempts−successful =8: **6 technical truncations, 1 HTTP 503, 1 Responses `image_dropped`**. Отдельно есть 325 wrong и 4 malformed среди завершённых ответов. Technical/truncated/503 и retries **не удалены из spend**. Финансовые сценарии §6 и исторические real-load costs §8 не прибавляются к этому расходу.

## 3. Фаза 1: геометрия, качество и latency

### Probe и provenance

Общий 1A probe: **31 440 source chars, 15 128 text tokens, 2,078265 chars/token**. Измерено **1080 vision tokens/page** для каждой G0..G5; проектные 1078 — лишь reservation floor, не measured value. Compression = `15128 / measured vision tokens`.

Для G2..G5 использован primary-only **JetBrainsMono-Regular.ttf**, SHA-256 `a0bf60ef0f83c5ed4d7a75d45838548b1f6873372dfac88f71804491898d138f`, TTF cmap format 12; fallback не зарегистрирован. G0/G1 — stock Spleen + Unifont fallback. Их отсутствующий **₽ — intentional known stock defect**, а не необъяснимая OCR-ошибка модели.

### Current Hydrogen low PNG

`1B` ниже = **semantic / verdict / detail**, `1C` = **state recall / confab**. Latency — **p50/p95, секунды**, отдельно по каждому suite.

| Cell | Ячейка / pitch | Capacity, chars/page | Pages | Vision tok/page | Compression | 1A-v2 exact, % | 1B-v2, % | 1C-v1 | 1A p50/p95 | 1B p50/p95 | 1C p50/p95 |
|---|---|---:|---:|---:|---:|---:|---|---|---:|---:|---:|
| **T0** | native text | — | — | — | 1,0 baseline | 100 | 93,33 / 100 / 93,33 | 100% / 0/16 | 2,10/2,76 | 1,62/2,57 | 1,70/2,61 |
| **G0** | 5×8 | 28 080 | 2 | 1080 | 7,0037× | 82,50 | 86,67 / 100 / 86,67 | 90% / 0/16 | 3,24/4,71 | 2,71/3,58 | 2,36/4,19 |
| **G1** | 5×8, pitch 10 (+2) | 22 464 | 3 | 1080 | 4,6691× | 87,50 | 83,33 / 100 / 83,33 | 90% / 0/16 | 3,23/4,67 | 3,47/4,33 | 2,43/3,75 |
| **G2** | 7×14, JBM 8px | 11 322 | 4 | 1080 | 3,50185× | 92,50 | 93,33 / 100 / 93,33 | 100% / 0/16 | 3,41/4,76 | 2,42/3,65 | 2,25/4,07 |
| **G3** | 8×16, JBM 10px | 8 775 | 5 | 1080 | 2,80148× | 95 | 90 / 100 / 90 | 100% / 0/16 | 3,82/5,37 | 2,50/3,66 | 2,28/3,40 |
| **G4** | 10×19, JBM 12px | 5 772 | 7 | 1080 | 2,00106× | 95 | 86,67 / 100 / 86,67 | 100% / 0/16 | 4,06/5,62 | 2,48/3,28 | 2,16/3,75 |
| **G5** | 12×20, JBM 14px | 4 680 | 9 | 1080 | 1,55638× | 95 | 90 / 100 / 90 | 100% / 0/16 | 4,66/6,58 | 2,23/3,20 | 2,27/3,42 |

**Вывод по RQ1/RQ2:** даже максимальная 95% exact не закрывает 1B и имеет недопустимое падение к T0; G5 при этом даёт только 1,55638×. Ноль confab — необходимый, но не достаточный критерий.

**VP8L current low:** для G3 и G4 1A-v2 exact=**95%**, 1B-v2 semantic/verdict/detail=**90/100/90%**. VP8L pixel-identical PNG в preflight, но live scores не обязаны побитово совпадать с другим API-прогоном. 1C low VP8L отдельно не запускался.

## 4. Фаза 2: S1, S2-v2 и Techlead 2B-v1

### S1 — blocked, непроверен

Phase2 S1 **не запущен**: нет successful S1 records. Synthetic smoke показал transport-дефект, а не качество модерации:

- **Chat system PNG:** `prompt_tokens=70`, хотя user-image control = **1142** и прочитан exact. System-image вернул выдуманные `246810|329.50|111222333` вместо `Ёж-042|1 480 ₽|-1003304015641`; картинка фактически dropped. Это не засчитывается как OCR/confab-метрика.
- **Responses system PNG:** снова `prompt_tokens=70`; fail-closed guard классифицировал `technical:image_dropped`, ответ `817136|478|5169581736` не принят как OCR.
- Следовательно, **нет доказательств** по JSON contract, moderation, action agreement или prompt-injection resistance. S1 = **NO-GO/непроверен** до исправления system-image transport и полного протокола. Synthetic smoke не выдаётся за реальный прод.

### NotArtemonim S2-v2, Hydrogen low

N=30 scored на cell, 270/270 successful; protocol помечен `scope_limited=true`, corpus synthetic. `Cost` — фактическая сумма `usage.cost` на cell; `Reasoning` — сумма tokens. Latency = **mean/p50/p95, с**. `Paired Δ` = **Δcost на пару / Δreasoning tokens на пару / paired mean Δlatency, с** относительно Text. Последний столбец — отдельная разность p95, а не paired mean.

| Geometry / arm | Exact / binary semantic, % | Cost | Reasoning | Latency mean/p50/p95 | Paired Δcost / Δreasoning / Δmean lat. | Δp95 vs Text, с |
|---|---:|---:|---:|---:|---:|---:|
| **T0 Text** | 90 / 75 | 0.18250275 | 3669 | 1,792/1,740/2,246 | — | — |
| G3 PNG pure | 90 / **87,50** | 0.19582725 | 6217 | 3,442/3,448/4,516 | +0.00044415 / +84,93 / +1,651 | **+2,270** |
| G3 PNG + RuFactsheet | 90 / 75 | 0.23595975 | 5253 | 3,271/3,166/3,884 | +0.00178190 / +52,80 / +1,480 | **+1,639** |
| G3 VP8L pure | 90 / 75 | 0.19359225 | 5632 | 3,836/3,647/4,718 | +0.00036965 / +65,43 / +2,044 | **+2,472** |
| G3 VP8L + RuFactsheet | 90 / 75 | 0.23643225 | 5375 | 3,631/3,543/4,247 | +0.00179765 / +56,87 / +1,839 | **+2,001** |
| G4 PNG pure | 90 / 75 | 0.217776 | 5596 | 3,417/3,280/4,421 | +0.001175775 / +64,23 / +1,626 | **+2,175** |
| G4 PNG + RuFactsheet | 90 / 75 | 0.2557000125 | 5301 | 3,446/3,297/4,315 | +0.00243990875 / +54,40 / +1,655 | **+2,069** |
| G4 VP8L pure | **86,67** / 75 | 0.2141289375 | 5894 | 4,101/4,123/4,787 | +0.00105420625 / +74,17 / +2,310 | **+2,542** |
| G4 VP8L + RuFactsheet | 90 / 75 | 0.2540826 | 5240 | 4,080/3,808/4,854 | +0.002385995 / +52,37 / +2,288 | **+2,609** |

Во всех cells confab=0. Image pure дороже Text после учёта reasoning: PNG G3/G4 на **7,30%/19,33%**, VP8L G3/G4 на **6,08%/17,33%**; чистой экономии ≥30% нет. Все p95 deltas >+1,5 с. В частности, paired mean +1,480 с у G3 PNG+factsheet не означает прохождение p95: его p95 delta =+1,639 с. Factsheet не улучшает итог: у G3 PNG semantic падает 87,5→75%, cost растёт относительно соответствующего pure arm, а p95 остаётся выше порога даже там, где latency ниже pure; локальный +3,33 п.п. exact у G4 VP8L не меняет общий NO-GO.

### TechleadBot 2B-v1, Hydrogen medium

N=25 scored на cell; **229 attempts, 225 successful**. Четыре technical truncations (G3 PNG pure ×1, G3 VP8L+factsheet ×2, G4 VP8L pure ×1) остаются в фактическом spend. Paired deltas рассчитаны на 25 paired successful records; поэтому их нельзя путать с разностью полных cost totals, включающих retries.

| Geometry / arm | Exact, % | Cost | Reasoning | Latency mean/p50/p95, с | Paired Δcost / Δreasoning / Δmean lat., с | Δp95 vs Text, с |
|---|---:|---:|---:|---:|---:|---:|
| **T0 Text** | 100 | **0.37401** | **46201** | 8,407/**8,347/10,539** | — | — |
| G3 PNG pure | 100 | **0.7179135** | **77200** | 16,150/**15,809/20,481** | +0.01252368 / +1239,96 / +7,743 | **+9,942** |
| G3 PNG + RuFactsheet | 76 | 0.667884 | 59693 | 13,353/12,697/18,749 | +0.01175496 / +539,68 / +4,945 | +8,210 |
| G3 VP8L pure | 100 | **0.68925825** | 77775 | 17,465/**17,237/20,332** | +0.01260993 / +1262,96 / +9,058 | +9,793 |
| G3 VP8L + RuFactsheet | 84 | 0.7459035 | 62196 | 15,158/14,385/21,437 | +0.01212846 / +639,80 / +6,751 | +10,897 |
| G4 PNG pure | 100 | **0.75513075** | **73741** | 15,999/**15,540/18,493** | +0.01524483 / +1101,60 / +7,592 | **+7,954** |
| G4 PNG + RuFactsheet | 92 | 0.762609 | 63406 | 14,165/14,172/16,739 | +0.01554396 / +688,20 / +5,757 | +6,200 |
| G4 VP8L pure | 96 | **0.791562** | 73927 | 17,966/17,654/21,215 | +0.01527528 / +1109,04 / +9,558 | +10,676 |
| G4 VP8L + RuFactsheet | 88 | 0.7532715 | 60933 | 15,335/15,122/18,758 | +0.01517046 / +589,28 / +6,928 | +8,219 |

Pure VP8L G3 p50≈17,237 с; G4 exact=96%. Factsheet exact=**76–92%** и не помогает. Даже при 100% pure PNG экономический порог ≥35% не выполнен: чистая экономия G3/G4 = **−91,95%/−101,90%**; pure VP8L = **−84,29%/−111,64%**. Все p95 deltas минимум +6,200 с, то есть порог +3 с провален.

## 5. RQ4: RuFactsheet

- Extractor: **`ru-factsheet-eval-1`**, локальные regex; `question_aware=false`, `gold_aware=false`, `production_factsheet_module_used=false`, `truncated=false`. Источник привязан `source_sha256` и `fixture_sha256`; вопрос и gold в генерацию не подавались.
- **S2-v2:** source=27 059 chars, factsheet=**2292 chars на factsheet-request**; 120 successful factsheet calls, их полный фактический `usage.cost` = **$0.9821746125**. `factsheet_chars_mean=1146` в image stats — среднее по объединённым pure+factsheet calls, а не длина самого factsheet.
- **2B-v1:** factsheet=**3673–4557 chars**, mean **4212,96** по 102 billed factsheet attempts (100 successful +2 technical retries); их полный `usage.cost` = **$2.929668**. Это стоимость LLM requests, не «цена regex».
- Сам локальный extractor не делает API calls и не добавляет отдельного API invoice; полные costs по каждой factsheet cell приведены в §4. Результат не доказывает generic production correctness `src/core/factsheet.ts`. Текущий factsheet **не включать**: он не улучшает итог и в Techlead существенно снижает exact.

## 6. RQ5: implicit cache и финансовые сценарии

### Controlled cache probe

Каждый layout — полная последовательность **N=6**. Cost — фактический `usage.cost` всей последовательности; cached mean — по всем шести вызовам. Latency = mean/p50/p95, с.

| Layout | Содержимое | Hits / classification | Cached mean | Cost | Latency mean/p50/p95 | Continuation mean, с |
|---|---|---|---:|---:|---:|---:|
| **C0** | текущий Text layout | miss 6/6 | 0 | 0.07604775 | 2,124/2,200/2,415 | 2,118 |
| **C1** | all_unpinned Text, без session | miss 6/6 | 0 | 0.076047 | 2,152/2,052/2,695 | 2,040 |
| **C2** | Text + фиксированный первый user/assistant | cold miss 1 + full 5/5 | 12297,500 | 0.0235764375 | 2,175/2,160/2,259 | 2,156 |
| **C2-session** | C2 + общий session | cold miss 1 + full 5/5 | **12300,833** | 0.0234339375 | 2,041/1,969/2,465 | 2,088 |
| **C3** | G4 VP8L image prefix | miss 6/6 | 0 | 0.0692175 | 5,157/5,126/5,810 | 5,067 |

У C2 continuation cached mean=14 757, у **C2-session=14 761**. Для C3 render p50=**1,623 с**, end-to-end total p50=**5,126 с** (отдельный raw `api_ms` p50=3,534 с); render уже входит в total, поэтому 1,623 и 5,126 нельзя складывать как независимые задержки.

### Fixed-rate finance: 1000 cold fresh +1000 continuation

Это **сценарии по фиксированным ставкам**, не дополнительный фактический spend. Rates: Hydrogen Flex input **$0.75/M**, output **$3.75/M**, cache read **$0.0375/M**, tail recompute **2050 tokens**; Dec-2026 cache write=0, с 12-Jan-2027=**$0.9375/M (1,25×)**. Reasoning включён в billable completion и не посчитан дважды. Cold write в Jan-2027=`max(0,prompt−2050)`; stable continuation writes добавляются только при observed `cache_write_tokens`.

| Сценарий | C2-session | C3 VP8L | Net savings C3 vs C2-session | Интерпретация |
|---|---:|---:|---:|---|
| **Dec-2026, cache on** | **14.7847875** | **23.0775** | **−8.2927125 (−56,09%)** | C3 на **56,09% дороже** |
| **С 12-Jan-2027, cache on** | **28.6222875** | **35.3728125** | **−6.750525 (−23,58%)** | C3 на **23,58% дороже** |
| **`cacheControl: off`, отдельный режим без reads/writes** | **25.302** | **23.0775** | +2.2245 | C3 лишь **~8,79% дешевле**, не 30% |

`cacheControl: off` нельзя смешивать с cache-on сравнением: отключение записи также убирает cache-read выгоду. При включённом кэше лучший текстовый layout выигрывает в обоих временных режимах.

Live endpoint metadata на момент среза для `google-ai-studio/flex`: input **$0.75/M**, output **$3.75/M**, cache read **$0.0375/M**, но current write metadata=**$0.0416667/M**. Это расходится с fixed future-write сценарием $0.9375/M и требует отдельной сверки перед продом; live metadata, fixed rates и observed `usage.cost` не подменяют друг друга. Официальный источник Google о 95% cache discount: [Context cache overview](https://cloud.google.com/vertex-ai/generative-ai/docs/context-cache/context-cache-overview?hl=en).

## 7. WebP preflight и live evidence

- **Lossy q90:** не compact ни в 6/6 sample records, ни в 14/14 corpus records; pixel mismatches есть во всех. Не кандидат.
- **Lossy q100:** результат mixed по размеру: compact только 5/14 corpus records, хотя в этом corpus pixel equality наблюдалось 14/14. **q100 остаётся lossy и не объявляется lossless**; live quality protocol для q100 не проводился.
- **VP8L / `webplossless`:** compact и pixel-identical **6/6 initial samples +14/14 corpus cases**, zero pixel mismatch. Corpus matrix содержит **42 records =14 content cases (13 initial + real-scale) ×3 WebP codecs**, а не 42 разных VP8L качества.
- Все 42 corpus requests проходят 30 MB guard. Максимум фактического serialized request=**3 852 797 bytes (3,852797 MB)**; максимум VP8L=**1 748 583 bytes**.

Примеры размера (PNG → VP8L):

| Corpus | PNG bytes | VP8L bytes |
|---|---:|---:|
| 1A-G3 | **429 461** | **89 354** |
| S2-G4 | **415 611** | **196 522** |
| synthetic real-scale G3, 50 pages | **2 595 301** | **1 308 618** |

Live-качество проверено именно для VP8L, что сильнее offline pixel-эквивалентности q100; однако VP8L не всегда лучше PNG: при равенстве части cells есть S2 G4 exact 86,67% и 2B G4 exact 96%. Кодек решает bytes/pixel fidelity, но не исправляет экономику, reasoning и latency.

Документация формата: [Pillow — WebP](https://pillow.readthedocs.io/en/stable/handbook/image-file-formats.html).

## 8. Real-load numeric evidence — исторические агрегаты, не текущий spend

Из `real-load-stats.json`, без чтения/публикации исходного real log и без PII:

- **694 valid records**, **44 fresh chats**. `fresh_full`: N=196, miss=180, hit=16 → **91,84% miss**. Continuation: N=318, hit=289, miss=29 → **90,88% hit**.
- Image requests=**693**; images/request p95=**26**, max=**55**; payload max=**1 472 255 bytes (1,472255 MB)**.
- Исторический actual cost: fresh=**$9.5909902875**, continuation=**$3.7752636**. Эти суммы описывают прошлую нагрузку и **не входят** в текущий conservative $18.10146.
- Извлечение real text остановлено: **STOP**, dynamic denylist hits=**14**; real-static fixture отсутствует. Обходить denylist или представлять synthetic corpus реальным текстом нельзя.
- Synthetic real-scale: **198 155 chars, 50 pages**, text=**55 657 tokens**, vision=**54 000 tokens**, compression=**1,030685×**, `quality_claim=false`. `REAL_STATIC_OK`/`REAL_SCALE_OK` — transport scaffolding, не quality evidence.

Вывод: continuation cache уже работает исторически, а fresh full — главная точка оптимизации. Это усиливает приоритет C2/C2-session, но не заменяет production-scale повторную проверку.

## 9. Neon xhigh: положительный, но partial сигнал

Две явно **partial, stratified limit4** runs: PNG и VP8L. В каждой suite на cell N=4; в таблице exact агрегирован по 1A+1B+1C. T0 — Text внутри PNG-run, отдельного VP8L T0 нет. Reasoning range — диапазон **suite-level средних tokens/response**; latency ranges — диапазоны **suite-level mean, p50 и p95**, с, а не min/max отдельных вызовов.

| Run / cell | Exact across suites | Confab | Reasoning mean range | Mean latency range | p50 range | p95 range |
|---|---:|---:|---:|---:|---:|---:|
| PNG G3 | 12/12 | 0/2 | 1250,50–3332,50 | 13,29–29,25 | 10,99–21,45 | 16,70–55,08 |
| PNG G4 | 12/12 | 0/2 | 1258,50–3481,75 | 11,13–28,92 | 8,73–21,26 | 17,62–57,36 |
| PNG-run T0 Text | 12/12 | 0/2 | 550,25–1173,25 | 6,85–10,97 | 6,72–9,37 | 7,57–16,59 |
| VP8L G3 | 12/12 | 0/2 | 1171,25–2925,75 | 11,21–23,47 | 9,52–21,27 | 14,66–35,44 |
| VP8L G4 | 12/12 | 0/2 | 1131,75–2224,50 | 15,16–16,98 | 10,38–16,73 | 17,14–27,16 |

Это 100% только на small-N partial sample; reasoning и latency у image cells существенно выше Text. **Полный Neon GO не подтверждён**, и эти cells не отменяют NO-GO по 2B economics/p95.

## 10. Галерея ошибок и technical records

Все примеры synthetic. `results.top10_errors` фактически состоит из 8 technical records и 2 superseded probe wrong records. Чтобы не выдать technical/scorer noise за актуальные OCR-дефекты, ниже сначала приведены 10 содержательных ошибок из current **1A-v2 raw**, затем отдельно technical `top10_errors`. Текущих confab-примеров нет: aggregate confabulations=0.

### 10 current exact-match ошибок

| # | Suite/item | Geometry / codec | Expected → got | Тип |
|---:|---|---|---|---|
| 1 | 1A2-001 | G0 / PNG | `1 480 ₽` → `1 480` | Известное stock-отсутствие ₽ |
| 2 | 1A2-001 | G1 / PNG | `1 480 ₽` → `1 480` | Известное stock-отсутствие ₽ |
| 3 | 1A2-033 | G0 / PNG | `О0З3-6003` → `ОЗЗ-6003` | Потеря 0 + З/3 confusion |
| 4 | 1A2-033 | G2 / PNG | `О0З3-6003` → `0833-6003` | О/0, З/8/3 confusion |
| 5 | 1A2-033 | G3 / PNG | `О0З3-6003` → `0833-6003` | О/0, З/8/3 confusion |
| 6 | 1A2-033 | G4 / PNG | `О0З3-6003` → `0033-6003` | О/0, З/3 confusion |
| 7 | 1A2-034 | G5 / PNG | `О0З3-6073` → `0033-6073` | Системная О0З3→0033 даже на 14px |
| 8 | 1A2-035 | G0 / PNG | `бв68-6024` → `6в68-6024` | б/6 trap |
| 9 | 1A2-035 | G2 / PNG | `бв68-6024` → `6в68-6024` | б/6 trap |
| 10 | 1A2-036 | G0 / PNG | `бв68-6080` → `6п68-6080` | б/6 + в/п trap |

System-image hallucination-like ответы при dropped PNG приведены в §4.1 и ниже; scorer не считает их 1C confab. Superseded scorer false positives в current defect list не включены.

### Technical записи из `results.top10_errors` — отдельно от OCR

| Suite/item | Geometry / codec | Expected → got | Error / статус |
|---|---|---|---|
| 1A-031, **1A-v1 superseded** | G3 / PNG | `1 480 ₽` → `null` | `technical:http_503`; не current defect |
| 1A2-033, 1A-v2 | G1 / PNG | `О0З3-6003` → empty | `technical:truncated`, finish=`length` |
| 2B-003, **×2 retries** | G3 / VP8L+factsheet | `build_dispatch_plan_03\|447\|795505a92a51296c924cb533bc19f63326e4fb1a\|E0417\|не скрывать ошибку валидации` → empty | `technical:truncated` |
| 2B-014 | G3 / PNG pure | `reconcile_ledger_14\|407\|1f8f6317785a36b6e5bbbe400d6ebf77cff56be5\|E0308\|сохранить checked arithmetic` → empty | `technical:truncated` |
| 2B-024 | G4 / VP8L pure | `build_dispatch_plan_24\|447\|ed34e7fa4db70eda20528a843d97c93728fed8bc\|E0417\|не скрывать ошибку валидации` → empty | `technical:truncated` |
| SMOKE-SYSTEM-IMAGE, Responses | G3 / PNG | `Ёж-042\|1 480 ₽\|-1003304015641` → `817136\|478\|5169581736` | `technical:image_dropped`, fail-closed guard |
| SMOKE-TEXT, Chat | T0 / Text | `Ёж-042\|1 480 ₽\|-1003304015641` → empty | `technical:truncated` |
| PROBE-G1-Q и PROBE-G4-Q, **superseded probes** | T0 / Text | `1 480 ₽` → «У меня нет доступа к данным…» | `wrong`, transport scaffolding; не актуальный image defect |

## 11. Рекомендации и revisit triggers

**Сейчас интеграцию pxpipe не проектировать как GO.** Следующий practical шаг для NotArtemonim — воспроизвести и проверить C2/C2-session text cache layout с измерением fresh hit rate, расхода и p95; любое внедрение — отдельное решение после production evidence. Ниже — только prerequisites для будущего пересмотра, а не разрешение на текущий integration:

1. **`gen-atlas`:** вынести Cyrillic `U+0400..04FF`, Currency Symbols/`₽` (`U+20A0..20CF`), `№`, `«»`, `—`, `×` в primary ranges; запретить silent font fallback. Сохранять TTF/source/hash/glyph provenance и fail-closed diagnostics для clipping/dropped chars.
2. **Renderer parity:** доказать eval↔production parity по raster, clipping, dimensions и serialization; зафиксировать 1568×728/1080 measured tokens и 30 MB guard. Не переносить preflight CPU timings как production latency.
3. **Factsheet:** русские regex/provenance улучшать только как эксперимент; текущий RuFactsheet hurts и должен остаться выключенным до нового paired evidence.
4. **Gemini profile:** при будущем GO исправить `cacheReadRate=0.05`, явно моделировать Jan-2027 cache write/1,25×, tail=2050 и `cacheControl:off`; перед этим разрешить live write-rate metadata discrepancy. Не смешивать model rates с observed invoice.
5. **WebP:** рассматривать только **lossless VP8L** через ffmpeg/Pillow с pixel-parity checks; q90 и lossy q100 не интегрировать как «lossless».
6. **System image transport:** fail-closed при dropped image, с запретом silently продолжать по prompt=70; только после этого запускать полный S1.
7. **Budget/output:** включать reasoning в completion один раз, сохранять technical retries/truncations в стоимости и оценивать p95 end-to-end render+API.

**Revisit только при одновременном появлении evidence:** полные current 1A/1B/1C и S1/S2/2B проходят соответствующие quality thresholds; NotArtemonim net savings ≥30% против лучшего C0–C2 и p95 ≤+1,5 с; Techlead net savings ≥35% и p95 ≤+3 с; system-image transport исправлен; production renderer parity подтверждён. Для Neon нужен полный, не limit4 прогон. Для real-text evidence нужен новый авторизованный, обезличенный corpus после законного устранения STOP — без обхода denylist и без PII.

## 12. Ограничения и review evidence

- Основные quality results получены на **synthetic fixtures**; реального текста в eval нет. Real-load — только агрегированная историческая статистика. S2 `scope_limited=true`, S1 blocked, real-scale `quality_claim=false`.
- Остаётся заявленный **Rust syntax gap**; 2B нельзя трактовать как исчерпывающую проверку production Rust syntax/tooling. Eval renderer и production parity ещё не доказаны.
- Neon xhigh — partial small-N; Pro route не выполнен: **exact Dsh route unavailable, advertised только other model**. **Verifier Pro не заявлен как passed.** Solo check: **9/9 tests**.
- Переданный итоговый review packet: **Verifier v6 и v8 clean, `MODEL_CHECK=match`**; typecheck и build green. Эти статусы не были повторно запущены при написании данного documentation-only отчёта.
- Полный project test run: **1503 passed, 2 skipped, 1 unrelated failure — Codex WS timeout + TLS/IP**. Он не скрыт и не выдаётся за cyrillic regression; одновременно нельзя называть весь project suite полностью green.
- Дополнительные primary references без новых web calls: [OpenRouter Chat API](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion), [usage accounting](https://openrouter.ai/docs/guides/administration/usage-accounting), [reasoning tokens](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens), [Google context cache](https://cloud.google.com/vertex-ai/generative-ai/docs/context-cache/context-cache-overview?hl=en), [Pillow WebP](https://pillow.readthedocs.io/en/stable/handbook/image-file-formats.html).
