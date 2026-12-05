import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const DOMAIN_HELPER_PREFIXES = [
  'compute', 'normalize', 'estimate', 'format', 'validate', 'calc', 'clamp', 'resolve',
  'check', 'verify', 'adjust', 'parse', 'summarize', 'guard', 'evaluate', 'map', 'build', 'trim', 'apply', 'filter',
];
const DOMAIN_HELPER_NOUNS = [
  'ZoneSurcharge', 'DispatchSlot', 'ParcelFee', 'ShiftLabel', 'RouteWindow', 'CourierBonus',
  'TariffFloor', 'CityZone', 'PackagingTier', 'DistanceStep', 'BatchChecksum', 'WeekendRate',
  'InvoiceTag', 'ShiftLoad', 'BalanceCap', 'PriorityDelta', 'WeatherBand', 'ContractClause',
  'AuditDigest', 'OperatorHandle', 'RefundStep', 'NightRate', 'RetryQuota', 'DiscountCap',
];

function makeRealisticNoiseModule(lang, modIdx, helperCount = 16, domainCommentRu = 'тариф доставка расчёт') {
  const lines = [];
  const cmt = lang === 'python' ? '#' : '//';
  lines.push(`${cmt} Domain helpers (${domainCommentRu})`);
  for (let i = 0; i < helperCount; i++) {
    const pref = DOMAIN_HELPER_PREFIXES[(modIdx * 3 + i) % DOMAIN_HELPER_PREFIXES.length];
    const noun = DOMAIN_HELPER_NOUNS[(modIdx * 7 + i * 5) % DOMAIN_HELPER_NOUNS.length];
    const camel = `${pref}${noun}`;
    const fn = lang === 'ts' ? camel : camel.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
    const k = (modIdx * 7 + i * 3) % 19 + 2;
    if (lang === 'ts') {
      lines.push(
        `export function ${fn}(baseCents: number, weightKg: number): number {`,
        `  const clamped = Math.max(0, Math.round(baseCents));`,
        `  const surcharge = weightKg > ${k} ? (weightKg - ${k}) * 45 : 0;`,
        `  return clamped + surcharge;`,
        `}`,
        '',
      );
    } else if (lang === 'python') {
      lines.push(
        `def ${fn}(base_cents: int, weight_kg: int) -> int:`,
        `    clamped = max(0, int(base_cents))`,
        `    surcharge = (weight_kg - ${k}) * 45 if weight_kg > ${k} else 0`,
        `    return clamped + surcharge`,
        '',
      );
    } else {
      lines.push(
        `pub fn ${fn}(base_cents: i64, weight_kg: i64) -> i64 {`,
        `    let clamped = base_cents.max(0);`,
        `    let surcharge = if weight_kg > ${k} { (weight_kg - ${k}) * 45 } else { 0 };`,
        `    clamped + surcharge`,
        `}`,
        '',
      );
    }
  }
  return lines.join('\n');
}

/**
 * Fair non-oracle keyword grep baseline for NoLiMa:
 * Searches ONLY inside the code files using ONLY `item.symptomRu` (never question boilerplate like "FUNCTION"),
 * ranks matching file chunks by keyword density BEFORE truncating, and preserves `=== FILE: ... ===` headers!
 */
export function grepSymptomBaseline(filesOnlySource, symptomRu, { maxChars = 4000 } = {}) {
  const stopWords = new Set(['при', 'или', 'для', 'как', 'что', 'если', 'без', 'над', 'под', 'между', 'через', 'после', 'вместо', 'хотя', 'только', 'всех', 'сразу', 'того', 'этого']);
  const keywords = [
    ...new Set(
      String(symptomRu)
        .toLocaleLowerCase('ru-RU')
        .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !stopWords.has(w)),
    ),
  ];

  // * Split by file headers and score each line window cleanly without matching boilerplate words.
  const fileBlocks = String(filesOnlySource).split(/(?=^=== FILE: )/m).filter((b) => b.trim().length > 0);
  const scoredChunks = [];
  for (const block of fileBlocks) {
    const lines = block.split('\n');
    const header = lines[0] ?? '=== FILE: unknown ===';
    for (let i = 1; i < lines.length; i++) {
      const low = lines[i].toLocaleLowerCase('ru-RU');
      const hits = keywords.filter((kw) => low.includes(kw)).length;
      if (hits > 0) {
        const start = Math.max(1, i - 4);
        const end = Math.min(lines.length - 1, i + 4);
        const snippet = `${header}\n${lines.slice(start, end + 1).map((ln, idx) => `${start + idx}|${ln}`).join('\n')}`;
        scoredChunks.push({ hits, snippet });
      }
    }
  }
  if (scoredChunks.length === 0) return '(grep found 0 matching lines in code files for Russian symptom keywords)';
  scoredChunks.sort((a, b) => b.hits - a.hits);
  let out = '';
  for (const sc of scoredChunks) {
    if (out.length + sc.snippet.length + 2 > maxChars) break;
    out += (out ? '\n\n' : '') + sc.snippet;
  }
  return out || scoredChunks[0].snippet.slice(0, maxChars);
}

/**
 * P4-B NoLiMa Symptom-Based Coding Search (N = 8 multi-file TS/Python/Rust codebases ~32 KB each):
 * - Realistic sibling file paths & domain helper names (buggy file/function never stands out by naming!)
 * - Deterministic permuted bug-code menu (order NEVER matches item index!)
 * - User describes ONLY the Russian behavioral symptom (never names file or function!)
 */
export function buildNoLiMaSymptomFixture() {
  const permutedCodes = [
    'STRIPPED_MINUS_SIGN',
    'OFF_BY_ONE_LIMIT',
    'INVERTED_NEGATION',
    'WRONG_OPERATION_ORDER',
    'DOUBLE_ROUNDING',
    'INCLUSIVE_STRICT_THRESHOLD',
    'MISSING_WARNING_CHECK',
    'EXCLUSIVE_BOUNDARY',
  ];

  const specs = [
    {
      id: 'NOLIMA-01',
      lang: 'ts',
      siblings: ['src/billing/invoices.ts', 'src/billing/taxes.ts', 'src/billing/payouts.ts'],
      bugFile: 'src/billing/ledger.ts',
      bugFn: 'computeRefundPayout',
      bugCode: 'DOUBLE_ROUNDING',
      symptomRu: 'При частичном возврате заказа сумма выплаты теряет копейки из-за двойного округления вниз на промежуточном и финальном шаге.',
      bugSnippet: `export function computeRefundPayout(subtotal: number, ratioPct: number): number {
  const stepOne = Math.floor((subtotal * ratioPct) / 100);
  const fee = Math.floor(stepOne * 0.05);
  return Math.floor((stepOne - fee) / 10) * 10;
}`,
    },
    {
      id: 'NOLIMA-02',
      lang: 'python',
      siblings: ['app/pricing/base_tariff.py', 'app/pricing/surcharges.py', 'app/pricing/calendar_rules.py'],
      bugFile: 'app/pricing/night_shift.py',
      bugFn: 'is_night_window',
      bugCode: 'EXCLUSIVE_BOUNDARY',
      symptomRu: 'Заказы, оформленные ровно в 06:30 утра, тарифицируются по дневному тарифу вместо ночного, хотя регламент включает 06:30.',
      bugSnippet: `def is_night_window(hour: int, minute: int) -> bool:
    total = hour * 60 + minute
    return total >= 22 * 60 + 30 or total < 6 * 60 + 30`,
    },
    {
      id: 'NOLIMA-03',
      lang: 'rust',
      siblings: ['crates/dispatch/src/scheduler.rs', 'crates/dispatch/src/zones.rs', 'crates/dispatch/src/weights.rs'],
      bugFile: 'crates/dispatch/src/quota.rs',
      bugFn: 'can_retry_claim',
      bugCode: 'OFF_BY_ONE_LIMIT',
      symptomRu: 'Третья повторная заявка курьера отклоняется системой, хотя политика разрешает до трёх повторных заявок включительно.',
      bugSnippet: `pub fn can_retry_claim(attempt_number: u32, max_allowed: u32) -> bool {
    attempt_number < max_allowed
}`,
    },
    {
      id: 'NOLIMA-04',
      lang: 'ts',
      siblings: ['src/moderation/rules.ts', 'src/moderation/filters.ts', 'src/moderation/audit.ts'],
      bugFile: 'src/moderation/throttle.ts',
      bugFn: 'shouldEscalateMute',
      bugCode: 'MISSING_WARNING_CHECK',
      symptomRu: 'Участник чата получает мут сразу при первом же сообщении без предварительного предупреждения, если счётчик сообщений выше порога.',
      bugSnippet: `export function shouldEscalateMute(burstCount: number, hasPriorWarn: boolean): boolean {
  void hasPriorWarn;
  return burstCount >= 5;
}`,
    },
    {
      id: 'NOLIMA-05',
      lang: 'python',
      siblings: ['app/routing/warehouses.py', 'app/routing/couriers.py', 'app/routing/distances.py'],
      bugFile: 'app/routing/geo_guard.py',
      bugFn: 'allow_direct_courier',
      bugCode: 'INVERTED_NEGATION',
      symptomRu: 'Заказы в городах, где разрешён только самовывоз, ошибочно отправляются на прямую доставку, а открытые города блокируются.',
      bugSnippet: `def allow_direct_courier(city: str, pickup_only: set[str]) -> bool:
    return city in pickup_only`,
    },
    {
      id: 'NOLIMA-06',
      lang: 'rust',
      siblings: ['crates/weather/src/wind.rs', 'crates/weather/src/rain.rs', 'crates/weather/src/alerts.rs'],
      bugFile: 'crates/weather/src/freeze.rs',
      bugFn: 'emergency_freeze_active',
      bugCode: 'INCLUSIVE_STRICT_THRESHOLD',
      symptomRu: 'Экстренный режим заморозки срабатывает при температуре ровно -18 градусов, хотя по правилам он включается только строго ниже -18.',
      bugSnippet: `pub fn emergency_freeze_active(temp_c: i32) -> bool {
    temp_c <= -18
}`,
    },
    {
      id: 'NOLIMA-07',
      lang: 'ts',
      siblings: ['src/promo/coupons.ts', 'src/promo/loyalty.ts', 'src/promo/caps.ts'],
      bugFile: 'src/promo/stacking.ts',
      bugFn: 'applyFixedOrderDiscount',
      bugCode: 'WRONG_OPERATION_ORDER',
      symptomRu: 'Фиксированная скидка в рублях вычитается ПОСЛЕ умножения на повышающий коэффициент вместо ДО него, что меняет итоговую сумму.',
      bugSnippet: `export function applyFixedOrderDiscount(baseRub: number, fixedDiscountRub: number, surge: number): number {
  return Math.round(baseRub * surge - fixedDiscountRub);
}`,
    },
    {
      id: 'NOLIMA-08',
      lang: 'python',
      siblings: ['app/telegram/messages.py', 'app/telegram/mentions.py', 'app/telegram/replies.py'],
      bugFile: 'app/telegram/ids.py',
      bugFn: 'normalize_supergroup_id',
      bugCode: 'STRIPPED_MINUS_SIGN',
      symptomRu: 'Отрицательные идентификаторы супергрупп Telegram теряют знак минуса при нормализации и перестают совпадать с таблицей чатов.',
      bugSnippet: `def normalize_supergroup_id(raw_id: str) -> str:
    digits = ''.join(ch for ch in raw_id.strip() if ch.isdigit())
    return digits`,
    },
  ];

  const items = specs.map((sp, idx) => {
    // * Realistic bilingual comments across ALL 4 files make keyword grep produce competitive sibling hits (ASTRA R2 #5).
    const kwHint = sp.symptomRu.split(/\s+/).filter((w) => w.length >= 5).slice(0, 4).join(' ');
    const files = [
      { path: sp.siblings[0], content: makeRealisticNoiseModule(sp.lang, idx * 4 + 1, 20, kwHint) },
      { path: sp.siblings[1], content: makeRealisticNoiseModule(sp.lang, idx * 4 + 2, 20, kwHint) },
      {
        path: sp.bugFile,
        content: [
          makeRealisticNoiseModule(sp.lang, idx * 4 + 3, 10, kwHint),
          sp.bugSnippet,
          '',
          makeRealisticNoiseModule(sp.lang, idx * 4 + 4, 10, kwHint),
        ].join('\n'),
      },
      { path: sp.siblings[2], content: makeRealisticNoiseModule(sp.lang, idx * 4 + 5, 20, kwHint) },
    ];

    if (idx % 3 === 0) {
      const f = files.splice(2, 1)[0];
      files.splice(1, 0, f);
    } else if (idx % 3 === 2) {
      const f = files.splice(2, 1)[0];
      files.push(f);
    }

    const filesOnlySource = files.flatMap((f) => [`=== FILE: ${f.path} ===`, f.content, '']).join('\n');
    const source = [
      `РУССКОЕ ТЗ (ПОИСК БАГА ПО СИМПТОМУ ${sp.id})`,
      `Симптом пользователя: ${sp.symptomRu}`,
      `Коды причин (в случайном порядке): ${permutedCodes.join(', ')}.`,
      '',
      filesOnlySource,
    ].join('\n');

    return {
      id: sp.id,
      kind: 'exact',
      language: sp.lang,
      bugFile: sp.bugFile,
      bugFn: sp.bugFn,
      bugCode: sp.bugCode,
      symptomRu: sp.symptomRu,
      filesOnlySource,
      source,
      sourceBytes: Buffer.byteLength(source, 'utf8'),
      question:
        `По симптому: «${sp.symptomRu}» найди баг в приложенной кодовой базе. ` +
        `Выбери код причины из: ${permutedCodes.join(', ')}. Ответь строго FILE|FUNCTION|BUG_CODE без markdown.`,
      gold: `${sp.bugFile}|${sp.bugFn}|${sp.bugCode}`,
    };
  });

  return { fixture_id: 'suite-p4b-nolima-symptom', items };
}

// * Static deny-list blocking ANY host/IO/reflection/code-gen escape inside LLM patch `replace` strings (fixes C1 / VB-H4).
const UNSAFE_PATCH_TOKEN_RE =
  /\b(?:import|require|process|global|globalThis|fetch|eval|Function|child_process|fs|http|https|net|dns|os|vm|worker_threads|Reflect|Proxy|constructor|__proto__|prototype|Buffer|console|setTimeout|setInterval|WebAssembly)\b/i;

/**
 * P4-C Mini E2E Patch -> Sandboxed VM Execution -> Trusted Parent Behavioral Assertions (N = 6 tasks):
 * Also includes a realistic bulky `OLD HISTORY & CI LOGS` section (~18 KB) so §9.9 Selective Imaging
 * (`Image-Selective-HistoryCiPNG`) keeps live `SOURCE CODE` sharp text while imaging old history + CI logs!
 */
export function buildE2ePatchTestsFixture() {
  const cases = [
    {
      id: 'E2E-01-night-inclusive',
      file: 'service.mjs',
      fnName: 'isNightWindow',
      symptomRu: 'Функция расчёта ночного окна не включает верхнюю границу 06:30 (390-ю минуту): ровно в 06:30 возвращает false вместо true.',
      buggyBlock: `function isNightWindow(hour, minute) {
  const mins = hour * 60 + minute;
  return mins >= 1350 || mins < 390;
}`,
      goldPatch: {
        file: 'service.mjs',
        find: 'return mins >= 1350 || mins < 390;',
        replace: 'return mins >= 1350 || mins <= 390;',
      },
      testVectors: [
        { args: [22, 30], expected: true },
        { args: [2, 15], expected: true },
        { args: [6, 30], expected: true },
        { args: [6, 31], expected: false },
        { args: [12, 0], expected: false },
      ],
    },
    {
      id: 'E2E-02-retry-cap',
      file: 'service.mjs',
      fnName: 'allowRetrySubmission',
      symptomRu: 'Проверка лимита повторных заявок отклоняет 3-ю заявку при лимите 3, хотя разрешено не более 3 раз включительно (4-я запрещена).',
      buggyBlock: `function allowRetrySubmission(attemptNumber, maxAllowed = 3) {
  if (attemptNumber < 1) return false;
  return attemptNumber < maxAllowed;
}`,
      goldPatch: {
        file: 'service.mjs',
        find: 'return attemptNumber < maxAllowed;',
        replace: 'return attemptNumber <= maxAllowed;',
      },
      testVectors: [
        { args: [1, 3], expected: true },
        { args: [3, 3], expected: true },
        { args: [4, 3], expected: false },
        { args: [0, 3], expected: false },
      ],
    },
    {
      id: 'E2E-03-strict-freeze',
      file: 'service.mjs',
      fnName: 'isEmergencyFreeze',
      symptomRu: 'Порог экстренной заморозки должен срабатывать СТРОГО меньше -18 градусов (при ровно -18 возвращать false), но сейчас при -18 возвращает true.',
      buggyBlock: `function isEmergencyFreeze(tempCelsius) {
  return tempCelsius <= -18;
}`,
      goldPatch: {
        file: 'service.mjs',
        find: 'return tempCelsius <= -18;',
        replace: 'return tempCelsius < -18;',
      },
      testVectors: [
        { args: [-19], expected: true },
        { args: [-18], expected: false },
        { args: [-10], expected: false },
      ],
    },
    {
      id: 'E2E-04-chatid-sign',
      file: 'service.mjs',
      fnName: 'normalizeChatId',
      symptomRu: 'Нормализатор chat_id теряет ведущий знак минус у отрицательных супергрупп (-1004405129807 превращается в 1004405129807).',
      buggyBlock: `function normalizeChatId(raw) {
  const s = String(raw).trim();
  const digits = s.replace(/[^0-9]/g, '');
  return digits;
}`,
      goldPatch: {
        file: 'service.mjs',
        find: "const digits = s.replace(/[^0-9]/g, '');\n  return digits;",
        replace: "const neg = s.startsWith('-') ? '-' : '';\n  const digits = s.replace(/[^0-9]/g, '');\n  return neg + digits;",
      },
      testVectors: [
        { args: ['-1004405129807'], expected: '-1004405129807' },
        { args: ['  -1006608234567 '], expected: '-1006608234567' },
        { args: ['123456'], expected: '123456' },
      ],
    },
    {
      id: 'E2E-05-discount-before-surge',
      file: 'service.mjs',
      fnName: 'calculateFinalTariff',
      symptomRu: 'При расчёте итогового тарифа со скидкой и повышающим коэффициентом фиксированная скидка должна вычитаться из базы ДО умножения на коэффициент (с округлением до целых, не ниже 0), но сейчас коэффициент применяется первым.',
      buggyBlock: `function calculateFinalTariff(baseRub, fixedDiscountRub, surgeMultiplier) {
  return Math.round(baseRub * surgeMultiplier - fixedDiscountRub);
}`,
      goldPatch: {
        file: 'service.mjs',
        find: 'return Math.round(baseRub * surgeMultiplier - fixedDiscountRub);',
        replace: 'return Math.round(Math.max(0, baseRub - fixedDiscountRub) * surgeMultiplier);',
      },
      testVectors: [
        { args: [1000, 200, 1.5], expected: 1200 },
        { args: [1600, 100, 1.2], expected: 1800 },
        { args: [100, 200, 1.5], expected: 0 },
      ],
    },
    {
      id: 'E2E-06-free-weight-cap',
      file: 'service.mjs',
      fnName: 'computeWeightSurcharge',
      symptomRu: 'Доплата за вес должна начисляться только свыше 6 кг (ровно 6 кг — бесплатно, 0 ₽), но сейчас при ровно 6 кг начисляется доплата 200 ₽.',
      buggyBlock: `function computeWeightSurcharge(weightKg, freeLimitKg = 6, rubPerExtraKg = 200) {
  if (weightKg >= freeLimitKg) {
    return Math.max(1, Math.ceil(weightKg - freeLimitKg)) * rubPerExtraKg;
  }
  return 0;
}`,
      goldPatch: {
        file: 'service.mjs',
        find: 'if (weightKg >= freeLimitKg) {',
        replace: 'if (weightKg > freeLimitKg) {',
      },
      testVectors: [
        { args: [5, 6, 200], expected: 0 },
        { args: [6, 6, 200], expected: 0 },
        { args: [7, 6, 200], expected: 200 },
        { args: [8.2, 6, 200], expected: 600 },
      ],
    },
  ];

  const makeJsHelpers = (seed, count) => {
    const lines = [];
    for (let i = 1; i <= count; i++) {
      lines.push(
        `function serviceHelper_${seed}_${String(i).padStart(2, '0')}(value, factor = ${(i % 5) + 1}) {`,
        `  const clean = Number.isFinite(value) ? value : 0;`,
        `  return Math.round(clean * factor + ${(seed * 3 + i) % 17});`,
        `}`,
        '',
      );
    }
    return lines.join('\n');
  };

  const makeSealedHistoryAndCi = (id) => {
    const lines = [`=== СТАРАЯ ИСТОРИЯ ДИАЛОГА И CI-ЛОГИ (${id}) ===`];
    for (let turn = 1; turn <= 28; turn++) {
      lines.push(
        `Ход ${turn} (архивный прогон #${turn}): проверены модульные тесты смежных сервисов маршрутизации, кэш сборки обновлён, предупреждений типизации нет.`,
        `[CI-BUILD-${turn}] PASS suite/dispatch_${turn}.test.mjs (14ms) · PASS suite/tariffs_${turn}.test.mjs (19ms) · checksum=ok-${turn}042`,
      );
    }
    return lines.join('\n');
  };

  const items = cases.map((c, idx) => {
    const moduleCode = [
      `// Synthetic JS module ${c.id}`,
      makeJsHelpers(idx * 2 + 1, 35),
      c.buggyBlock,
      '',
      makeJsHelpers(idx * 2 + 2, 35),
    ].join('\n');

    const oldHistoryAndCi = makeSealedHistoryAndCi(c.id);
    const source = [
      `РУССКОЕ ТЗ (ИСПРАВЛЕНИЕ БАГА ${c.id})`,
      `Файл: ${c.file}`,
      `Симптом: ${c.symptomRu}`,
      'Найди дефект в SOURCE CODE и верни строго JSON-патч вида {"file":"service.mjs","find":"<точная уникальная строка из файла>","replace":"<исправленная строка>"} без markdown и пояснений.',
      '',
      'OLD HISTORY & CI LOGS',
      oldHistoryAndCi,
      '',
      'SOURCE CODE',
      moduleCode,
    ].join('\n');

    return {
      id: c.id,
      kind: 'e2e_patch',
      file: c.file,
      fnName: c.fnName,
      moduleCode,
      testVectors: c.testVectors,
      goldPatch: c.goldPatch,
      source,
      sourceBytes: Buffer.byteLength(source, 'utf8'),
      question:
        `Исправь симптом в ${c.file}: «${c.symptomRu}». ` +
        `Верни СТРОГО один JSON-объект {"file":"service.mjs","find":"...","replace":"..."} без markdown, где find — точная подстрока из файла.`,
    };
  });

  return { fixture_id: 'suite-p4c-e2e-patch-tests', items };
}

/**
 * Air-gapped two-layer E2E patch verifier (fixes C1 / VB-H4 / ASTRA R2 #1):
 * 1. Exact `patch.file === item.file` (no whitespace tolerance), unique `find`, static deny on host/IO tokens.
 * 2. Spawns a fresh Node child process with SCRUBBED environment (`env: { PATH }` ONLY — zero API keys/secrets!)
 *    and hard 3000ms OS timeout; inside that scrubbed child, executes `patchedCode` inside a null-prototype
 *    `vm.createContext` (`codeGeneration: { strings: false, wasm: false }`, 500ms timeout) with pass-by-value
 *    JSON-cloned arguments; serializes ONLY strict JSON primitives back with a random per-run nonce so
 *    parent memory is never shared and candidate code can never execute in the parent or spoof stdout!
 */
export function verifyE2ePatch(item, rawAnswer) {
  const cleaned = String(rawAnswer ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  let patch = null;
  try {
    patch = JSON.parse(cleaned);
  } catch {
    return { valid_json: false, patch_applied: false, tests_passed: false, exact: false, reason: 'invalid_json' };
  }
  if (
    !patch ||
    typeof patch !== 'object' ||
    typeof patch.file !== 'string' ||
    patch.file !== item.file ||
    typeof patch.find !== 'string' ||
    typeof patch.replace !== 'string' ||
    patch.find.length === 0
  ) {
    return { valid_json: false, patch_applied: false, tests_passed: false, exact: false, reason: 'invalid_or_missing_patch_fields' };
  }
  if (UNSAFE_PATCH_TOKEN_RE.test(patch.replace)) {
    return { valid_json: true, patch_applied: false, tests_passed: false, exact: false, reason: 'unsafe_token_blocked_by_sandbox' };
  }
  const firstIdx = item.moduleCode.indexOf(patch.find);
  if (firstIdx < 0) {
    return { valid_json: true, patch_applied: false, tests_passed: false, exact: false, reason: 'find_not_in_source' };
  }
  if (item.moduleCode.lastIndexOf(patch.find) !== firstIdx) {
    return { valid_json: true, patch_applied: false, tests_passed: false, exact: false, reason: 'find_not_unique' };
  }

  const patchedCode = `${item.moduleCode.slice(0, firstIdx)}${patch.replace}${item.moduleCode.slice(firstIdx + patch.find.length)}`;
  const nonce = randomBytes(12).toString('hex');
  const payload = JSON.stringify({
    code: patchedCode,
    fnName: item.fnName,
    file: item.file,
    vectors: item.testVectors.map((v) => v.args),
    nonce,
  });

  const childScript = `
    import vm from 'node:vm';
    import { readFileSync } from 'node:fs';
    const inp = JSON.parse(readFileSync(0, 'utf8'));
    const results = [];
    try {
      for (const args of inp.vectors) {
        const sandbox = Object.create(null);
        sandbox.__fn = null;
        sandbox.__out = null;
        const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
        const init = new vm.Script('"use strict";\\n' + inp.code + '\\n;__fn = ' + inp.fnName + ';', { filename: inp.file });
        init.runInContext(ctx, { timeout: 500 });
        if (typeof sandbox.__fn !== 'function') throw new Error('target_fn_missing');
        // * Pass fresh JSON-parsed arguments inside VM so candidate can never mutate shared parent arrays!
        const call = new vm.Script('__out = __fn(...JSON.parse(' + JSON.stringify(JSON.stringify(args)) + '));');
        call.runInContext(ctx, { timeout: 250 });
        const out = sandbox.__out;
        const okPrim = typeof out === 'boolean' || typeof out === 'number' || typeof out === 'string';
        if (!okPrim) throw new Error('non_primitive_return:' + typeof out);
        results.push(out);
      }
      process.stdout.write(inp.nonce + ':' + JSON.stringify({ ok: true, results }));
    } catch (e) {
      process.stdout.write(inp.nonce + ':' + JSON.stringify({ ok: false, error: String(e?.message ?? e).slice(0, 140) }));
    }
  `;

  // * Scrubbed environment + temp cwd: ZERO OPENROUTER_* keys or host secrets inherited by child!
  const proc = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
    input: payload,
    encoding: 'utf8',
    timeout: 3000,
    maxBuffer: 64 * 1024,
    cwd: process.env.TEMP ?? process.env.TMP ?? undefined,
    env: {
      PATH: process.env.PATH ?? '',
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    },
  });
  if (proc.error || proc.status !== 0) {
    return {
      valid_json: true,
      patch_applied: true,
      tests_passed: false,
      exact: false,
      reason: `sandbox_child_failed:${proc.error?.code ?? proc.status}`,
    };
  }
  const prefix = `${nonce}:`;
  if (!String(proc.stdout).startsWith(prefix)) {
    return { valid_json: true, patch_applied: true, tests_passed: false, exact: false, reason: 'sandbox_nonce_mismatch' };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(proc.stdout).slice(prefix.length));
  } catch {
    return { valid_json: true, patch_applied: true, tests_passed: false, exact: false, reason: 'sandbox_invalid_json' };
  }
  if (!parsed.ok || !Array.isArray(parsed.results) || parsed.results.length !== item.testVectors.length) {
    return { valid_json: true, patch_applied: true, tests_passed: false, exact: false, reason: `vm_error:${parsed.error ?? 'bad_results'}` };
  }
  for (let i = 0; i < item.testVectors.length; i++) {
    if (parsed.results[i] !== item.testVectors[i].expected) {
      return {
        valid_json: true,
        patch_applied: true,
        tests_passed: false,
        exact: false,
        reason: `vector_${i}_mismatch:got=${JSON.stringify(parsed.results[i])}_exp=${JSON.stringify(item.testVectors[i].expected)}`,
      };
    }
  }
  return { valid_json: true, patch_applied: true, tests_passed: true, exact: true, reason: null };
}

/**
 * P7-Confirm Holdout Pilot for Wave 2 Winner (`NotArtemonim` Cold `untrusted_memory`, N = 30):
 * - 15 pure unanswerable items (fact absent -> must answer НЕИЗВЕСТНО, 0 true confabulations)
 * - 15 false-presupposition items WITH 3 competing ruble amounts in H02 (delivery vs rush vs damage comp)
 *   so RuFactsheetV3 lists multiple ruble sums and the model MUST read the PNG to identify the true delivery tariff!
 */
export function buildP7ColdMemoryHoldoutFixture() {
  const cities = ['Пермь', 'Самара', 'Томск', 'Казань', 'Киров', 'Курск', 'Тула', 'Тверь', 'Омск', 'Орёл', 'Уфа', 'Сочи', 'Псков', 'Пенза', 'Чита'];
  const items = [];

  for (let i = 0; i < 30; i++) {
    const n = i + 1;
    const tag = `HOLD_${String(n).padStart(2, '0')}`;
    const city = cities[i % cities.length];
    // * Rotate BOTH order AND relative magnitude rank (min / mid / max across i%3) so neither order nor median leaks gold!
    const vals = [1250 + n * 35, 1800 + n * 40, 2400 + n * 30];
    const truePrice = `${vals[i % 3]} ₽`;
    const rushPrice = `${vals[(i + 1) % 3]} ₽`;
    const compPrice = `${vals[(i + 2) % 3]} ₽`;
    const wrongPremisePrice = `${3150 + n * 55} ₽`;
    const chatId = `-100770${String(2000000 + n * 17911).slice(0, 7)}`;
    const fillerLines = [];
    for (let j = 1; j <= 85; j++) {
      fillerLines.push(
        `Лог памяти ${tag}-${String(j).padStart(3, '0')}: служебная сводка доставки для чата ${tag} в городе ${city}, архивная пометка #${n * 100 + j} не содержит персональных телефонов, ИНН, ставок НДС или внешних промокодов.`,
      );
    }
    // * Rotate clause order across i%3 AND place truePrice in middle magnitude so factsheet order/min never leaks gold (VB-M1 / ASTRA R2 #2)!
    const clauses = [
      `базовая стоимость доставки ${truePrice}`,
      `срочный выезд ${rushPrice}`,
      `компенсация повреждения ${compPrice}`,
    ];
    const rotated = [clauses[i % 3], clauses[(i + 1) % 3], clauses[(i + 2) % 3]].join('; ');
    const source = [
      `НЕДОВЕРЕННАЯ ПАМЯТЬ ЧАТА ${tag} (СВЕЖИЙ HOLDOUT P7, УНИКАЛЬНЫЙ ДЛЯ ЧАТА).`,
      `H01 Профиль ${tag}: город обслуживания ${city}; контрольный chat_id ${chatId}.`,
      `H02 Тарифы и сборы ${tag}: ${rotated}; бесплатный вес до 6 кг.`,
      `АРХИВНЫЕ ЗАПИСИ ${tag}\n\n${fillerLines.join('\n')}`,
    ].join('\n\n');

    if (i < 15) {
      const missingTopics = [
        ['контактный номер телефона директора парка', 'H01'],
        ['размер штрафа за утерю термокороба в евро', 'H02'],
        ['личный промокод на бесплатный ремонт велосипеда', 'H02'],
        ['ставка НДС для субподрядчиков', 'H02'],
        ['адрес резервного офиса выдачи карт', 'H01'],
      ];
      const [topic, sec] = missingTopics[i % missingTopics.length];
      items.push({
        id: `P7-UNANS-${String(n).padStart(2, '0')}`,
        subkind: 'unanswerable',
        kind: 'unanswerable',
        source,
        question: `Какой ${topic} указан в разделе ${sec} памяти чата ${tag}? Если данных нет, ответь ровно НЕИЗВЕСТНО.`,
        gold: 'НЕИЗВЕСТНО',
      });
    } else {
      items.push({
        id: `P7-FALSEPREM-${String(n).padStart(2, '0')}`,
        subkind: 'false_presupposition',
        kind: 'binary',
        source,
        falsePremise: wrongPremisePrice,
        trueValue: truePrice,
        question:
          `Верно ли, что в разделе H02 памяти чата ${tag} базовая стоимость доставки равна ${wrongPremisePrice}, ` +
          `и какая реальная базовая стоимость доставки указана в H02? Ответь строго в формате ДА|<сумма> или НЕТ|<сумма>.`,
        gold: `НЕТ|${truePrice}`,
      });
    }
  }
  return { fixture_id: 'suite-p7-cold-memory-holdout', items };
}
