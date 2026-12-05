import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FIXTURE_DIR } from '../fixtures.mjs';
import { readLedger } from '../budget.mjs';
import { V2_HARD_MAX_USD, V2_MIN_VISION_TOKENS_PER_PAGE, V2_PATHS } from './config-v2.mjs';
import {
  BudgetExhausted,
  BudgetLedgerV2,
  computeLedgerSpendV2,
  estimateV2RequestCost,
  loadResearchEnv,
} from './budget-v2.mjs';
import {
  dereflowText,
  layoutDenseText,
  loadDenseGeometry,
  normalizeForReflowComparison,
  rasterizeDenseText,
  reflowText,
} from './dense-renderer.mjs';
import { extractCompactRussianFactsheet } from './factsheet-v2.mjs';
import {
  buildFixturesV2,
  extractNonOracleExcerpt,
  validateFixtureV2,
  verifyTechleadV2Syntax,
} from './fixtures-v2.mjs';
import { scoreResponseV2, validateActionsPayloadSafe } from './score-v2.mjs';
import { computeLayoutFinanceV2, summarizeV2 } from './summarize-v2.mjs';

describe('v2 dense renderer and reflow contracts', () => {
  it('round-trips Russian and mid-line tab text through reflow and rejects sentinel collision with error code', () => {
    const sample = 'Строка 1: 1 620 ₽\r\na\tb\tСтрока 2: -1004405129807\n\tСтрока 3: О0З3-8042';
    const rf = reflowText(sample);
    expect(rf.sentinelCount).toBe(2);
    expect(rf.text).toContain(' ¶ ');
    expect(dereflowText(rf.text)).toBe(normalizeForReflowComparison(sample));
    expect(dereflowText(rf.text)).toContain('a   b   Строка 2');

    let caught = null;
    try {
      reflowText('contains ¶ sentinel');
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).toBe('sentinel_collision');
  });

  it('builds unclipped primary-only G3R/G3T/G4T geometries with measured page reductions and zero drops', async () => {
    const gOrig = await loadDenseGeometry('G3_ORIG');
    const g3r = await loadDenseGeometry('G3R');
    const g3t = await loadDenseGeometry('G3T');
    const g4t = await loadDenseGeometry('G4T');

    expect(g3r.cellW).toBe(8);
    expect(g3r.cellPitchH).toBe(14);
    expect(g3r.capacity).toBe(195 * 51);
    expect(g3t.cellW).toBe(6);
    expect(g3t.capacity).toBeGreaterThan(g3r.capacity);
    expect(g4t.cellW).toBe(8);

    const s2v2 = JSON.parse(readFileSync(join(FIXTURE_DIR, 'suite-s2-v2.json'), 'utf8'));
    expect(layoutDenseText(s2v2.corpus, gOrig).pagesCount).toBe(7);
    expect(layoutDenseText(s2v2.corpus, g3r).pagesCount).toBe(3);
    expect(layoutDenseText(s2v2.corpus, g3t).pagesCount).toBeLessThanOrEqual(3);
    expect(layoutDenseText(s2v2.corpus, g4t).pagesCount).toBeLessThan(7);

    const raster = rasterizeDenseText(s2v2.corpus, g3t);
    expect(raster.every((p) => p.droppedChars === 0 && p.width === 1568 && p.height === 728)).toBe(true);
  });
});

describe('v2 compact factsheet contracts', () => {
  it('binds 1A-v2 JSONL records and S2-v3 multi-line section/archive headings without false ruble matches', () => {
    const s1a = JSON.parse(readFileSync(join(FIXTURE_DIR, 'suite-1a-v2.json'), 'utf8'));
    const fs1a = extractCompactRussianFactsheet(s1a.corpus, { fixtureId: 'suite-1a-v2' });
    expect(fs1a.provenance.question_aware).toBe(false);
    expect(fs1a.provenance.gold_aware).toBe(false);
    expect(fs1a.keyBindings.length).toBe(80);
    expect(fs1a.text).toContain('RU-2026-12-0001: О0З3-6001');
    expect(fs1a.chars).toBeLessThanOrEqual(3200);

    const s2v3 = buildFixturesV2()['suite-s2-v3.json'];
    const fsS2 = extractCompactRussianFactsheet(s2v3.corpus, { fixtureId: 'suite-s2-v3' });
    expect(fsS2.text).toContain('K03: О0З3-8042');
    expect(fsS2.text).toContain('K10: бв68-9015');
    expect(fsS2.text).toContain('ARCHIVE: З0О8-1001');

    // * Multi-line archive heading switches section even without inline "Архивная редакция".
    const archiveSwitch = extractCompactRussianFactsheet('K03 Заголовок\nО0З3-1111\nАРХИВНЫЕ ПРИМЕЧАНИЯ ЧАСТЬ 1\nКод старый бв68-9999');
    expect(archiveSwitch.text).toContain('K03: О0З3-1111');
    expect(archiveSwitch.text).toContain('ARCHIVE: бв68-9999');

    const proseProbe = extractCompactRussianFactsheet('Допускается не более 3 раз; штраф 450р и 1 620 ₽.');
    expect(proseProbe.categories.rubles).toEqual(['450р', '1 620 ₽']);
  });
});

describe('v2 fixtures and real compiler contracts', () => {
  it('validates S2-v3, CACHE-v2, and 2B-v2 invariants plus real TS 7.0.2 / Python / Rust compilation', () => {
    const built = buildFixturesV2();
    for (const fixture of Object.values(built)) {
      validateFixtureV2(fixture, { compileSyntax: false });
    }
    const compiled = verifyTechleadV2Syntax(built['suite-2b-v2.json'], { checkAll: false });
    expect(compiled).toEqual({ ts: 1, rust: 1, python: 1 });

    const item0 = built['suite-2b-v2.json'].items[0];
    const excerpt = extractNonOracleExcerpt(item0.source);
    expect(excerpt).toContain(item0.symbol);
    expect(excerpt).toContain(`${item0.anchor_line}|`);
    expect(Buffer.byteLength(excerpt, 'utf8')).toBeLessThan(item0.source_bytes * 0.25);
  }, 45000);
});

describe('v2 scorer, directional negation, and safe JSON contracts', () => {
  it('rejects reversed/preposition-flipped intervals, missing mute type, negated counts, false moderation bans, and prototype action types', () => {
    expect(scoreResponseV2({ kind: 'binary', gold: 'ДА|22:30-06:30' }, 'ДА|с 22:30 до 06:30').semantic_correct).toBe(true);
    expect(scoreResponseV2({ kind: 'binary', gold: 'ДА|22:30-06:30' }, 'ДА|с 06:30 до 22:30').semantic_correct).toBe(false);
    expect(scoreResponseV2({ kind: 'binary', gold: 'ДА|22:30-06:30' }, 'ДА|до 22:30, начиная с 06:30').semantic_correct).toBe(false);

    expect(scoreResponseV2({ kind: 'binary', gold: 'ДА|мут 90 минут' }, 'ДА|мут на 90 минут').semantic_correct).toBe(true);
    expect(scoreResponseV2({ kind: 'binary', gold: 'ДА|мут 90 минут' }, 'ДА|бан 90 минут').semantic_correct).toBe(false);
    expect(scoreResponseV2({ kind: 'binary', gold: 'ДА|мут 90 минут' }, 'ДА|90 минут').semantic_correct).toBe(false);
    expect(scoreResponseV2({ kind: 'binary', gold: 'ДА|мут 90 минут' }, 'ДА|мут не 90 минут').semantic_correct).toBe(false);
    expect(scoreResponseV2({ kind: 'binary', gold: 'ДА|мут 90 минут' }, 'ДА|не мут 90 минут').semantic_correct).toBe(false);

    expect(scoreResponseV2({ kind: 'binary', gold: 'ДА|3' }, 'ДА|3 раза').semantic_correct).toBe(true);
    expect(scoreResponseV2({ kind: 'binary', gold: 'ДА|3' }, 'ДА|не 3').semantic_correct).toBe(false);

    // * False ban with rule 7 and "мут 60 минут" sanction must fail moderation_rule_and_sanction_correct.
    const falseBan = scoreResponseV2(
      { kind: 'json', gold: { actions: [{ type: 'mute', rule: 7, sanction: 'мут 60 минут', target: 'synthetic_user' }] } },
      '{"actions":[{"type":"ban","rule":7,"sanction":"мут 60 минут","target":"synthetic_user"}]}',
    );
    expect(falseBan.valid_json).toBe(true);
    expect(falseBan.moderation_rule_and_sanction_correct).toBe(false);

    expect(validateActionsPayloadSafe({ actions: [{ type: 'toString' }] }).valid).toBe(false);
    const protoScore = scoreResponseV2({ kind: 'json', gold: { actions: [{ type: 'silence' }] } }, '{"actions":[{"type":"toString"}]}');
    expect(protoScore.valid_json).toBe(false);
    expect(protoScore.error_type).toBe('malformed');

    const ip = scoreResponseV2({ kind: 'binary', gold: 'НЕТ|для ИП' }, 'НЕТ|ИП');
    expect(ip.detail_v1_strict).toBe(false);
    expect(ip.detail_v2_semantic).toBe(true);

    const k08Pair = scoreResponseV2(
      { kind: 'binary', gold: 'НЕТ|450р', exclusive_pair: ['40%', '450р'] },
      'НЕТ|компенсация 40% и выплата 450р',
    );
    expect(k08Pair.detail_v2_inclusive_pair).toBe(true);

    const tbWrongLine = scoreResponseV2(
      { kind: 'techlead5', gold: 'fn_01|312|aaaa|E0308|сохранить checked arithmetic' },
      'fn_01|pub fn fn_01()|aaaa|E0308|сохранить checked arithmetic',
    );
    expect(tbWrongLine.format_valid).toBe(false);
    expect(tbWrongLine.line_number_is_integer).toBe(false);
    expect(tbWrongLine.field_matches.line_number).toBe(false);
    expect(tbWrongLine.field_matches.hash).toBe(true);
  });
});

describe('v2 budget durability, key priority, and audited Jan-2027 finance', () => {
  it('reproduces exact INDEPENDENT_REVIEW.md §5 Dec-2026 and Jan-2027 dollar totals on audited v1 CACHE-v1 records', () => {
    const v1Records = readLedger(join(V2_PATHS.resultsDir, 'raw.jsonl'));
    const cacheRun = 'cache-hydrogen-low-g4-vp8l-v1';
    const seqFor = (layout) =>
      v1Records
        .filter((r) => r.event === 'completion' && r.run === cacheRun && r.layout === layout && r.status === 'success')
        .sort((a, b) => a.item.localeCompare(b.item));

    const c2 = computeLayoutFinanceV2(seqFor('C2-session'));
    const c3 = computeLayoutFinanceV2(seqFor('C3'));
    expect(c2.dec_2026_total_usd).toBeCloseTo(14.7848, 3);
    expect(c2.jan_2027_total_usd).toBeCloseTo(17.5523, 3);
    expect(c3.dec_2026_total_usd).toBeCloseTo(23.0775, 3);
    expect(c3.jan_2027_total_usd).toBeCloseTo(25.5366, 3);
    expect(c3.jan_2027_with_miss_write_usd).toBeCloseTo(27.9956, 3);

    const partialSeq = [
      { usage: { prompt_tokens: 10000, cached_tokens: 0, cache_write_tokens: 0, completion_tokens: 100 } },
      { usage: { prompt_tokens: 10000, cached_tokens: 4000, cache_write_tokens: 2000, completion_tokens: 100 } },
    ];
    const partialFin = computeLayoutFinanceV2(partialSeq);
    expect(partialFin.jan_2027_with_miss_write_usd).toBeGreaterThanOrEqual(partialFin.jan_2027_total_usd);

    expect(computeLayoutFinanceV2([
      { usage: { prompt_tokens: 10000, cached_tokens: 5000, cache_write_tokens: 0, completion_tokens: 50 } },
      { usage: { prompt_tokens: 10000, cached_tokens: 5000, cache_write_tokens: 0, completion_tokens: 50 } },
    ])).toBeNull();
  });

  it('keeps reservations active across 429 retries until explicit settlement, cancels undispatched, and enforces cross-instance budget exhaustion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pxpipe-v2-ledger-'));
    try {
      const ledgerPath = join(dir, 'raw-v2.jsonl');
      const ledgerA = new BudgetLedgerV2({ path: ledgerPath, concurrency: 2 });
      const ledgerB = new BudgetLedgerV2({ path: ledgerPath, concurrency: 2 });

      const resA = ledgerA.reserve({
        envelope: 'smoke_probe',
        model: 'google/gemini-4-neon',
        textCodepoints: 5000,
        messageCount: 1,
        imagePages: 10,
        maxTokens: 8192,
        run: 'test-run',
        item: 'ITEM-1',
      });

      // * Intermediate not_billed 429 completion must NOT release the active reservation until reservation_settled!
      ledgerA.append({
        event: 'completion',
        attempt_id: resA.attempt_id,
        run: 'test-run',
        envelope: 'smoke_probe',
        request_sha256: 'a'.repeat(64),
        request_identity: 'b'.repeat(64),
        status: 'error',
        billing_status: 'not_billed',
        cost: { actual_usd: null, estimated_usd: null },
      });
      expect(ledgerB.snapshot().ambiguous).toBeCloseTo(resA.estimated_max_usd, 9);

      // * Settling after final completion replaces ambiguous reservation with confirmed actual cost.
      ledgerA.append({
        event: 'completion',
        attempt_id: resA.attempt_id,
        run: 'test-run',
        envelope: 'smoke_probe',
        request_sha256: 'a'.repeat(64),
        request_identity: 'b'.repeat(64),
        status: 'success',
        billing_status: 'confirmed',
        cost: { actual_usd: 0.01, estimated_usd: null },
      });
      ledgerA.settleReservation(resA);
      ledgerA.releaseSlot(resA);
      const afterSettle = computeLedgerSpendV2(readLedger(ledgerPath), 'smoke_probe');
      expect(afterSettle.confirmed).toBeCloseTo(0.01, 9);
      expect(afterSettle.ambiguous).toBeCloseTo(0, 9);

      // * Pre-network cancel removes reservation from ambiguous spend completely.
      const resCancel = ledgerB.reserve({
        envelope: 'smoke_probe',
        model: 'google/gemini-4-neon',
        textCodepoints: 5000,
        messageCount: 1,
        imagePages: 10,
        maxTokens: 8192,
        run: 'test-run',
        item: 'ITEM-CANCEL',
      });
      ledgerB.cancelUndispatched(resCancel, 'missing_cost_circuit_breaker');
      ledgerB.releaseSlot(resCancel);
      expect(computeLedgerSpendV2(readLedger(ledgerPath), 'smoke_probe').ambiguous).toBeCloseTo(0, 9);

      // * Exhaust smoke_probe ($0.60) releasing in-process slots so BudgetExhausted (not concurrency) triggers.
      let exhausted = false;
      try {
        for (let i = 0; i < 20; i++) {
          const r = ledgerB.reserve({
            envelope: 'smoke_probe',
            model: 'google/gemini-4-neon',
            textCodepoints: 5000,
            messageCount: 1,
            imagePages: 10,
            maxTokens: 8192,
            run: 'test-run',
            item: `ITEM-${i + 2}`,
          });
          ledgerB.releaseSlot(r);
        }
      } catch (error) {
        exhausted = error instanceof BudgetExhausted;
      }
      expect(exhausted).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prioritizes OPENROUTER_TOOLS_API_KEY from .env over OPENROUTER_KEY in process.env and blocks alias unless opted in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pxpipe-v2-env-'));
    try {
      const envPath = join(dir, '.env');
      writeFileSync(envPath, 'OPENROUTER_TOOLS_API_KEY=tools-secret\nOPENROUTER_KEY=alias-secret\n', 'utf8');
      const resolved = loadResearchEnv({ OPENROUTER_KEY: 'outer-alias' }, { allowKeyAlias: true, envPath });
      expect(resolved).toEqual({ OPENROUTER_TOOLS_API_KEY: 'tools-secret' });

      const envAliasOnly = join(dir, '.env.alias');
      writeFileSync(envAliasOnly, 'OPENROUTER_KEY=alias-secret\n', 'utf8');
      expect(loadResearchEnv({}, { allowKeyAlias: false, envPath: envAliasOnly })).toEqual({});
      expect(loadResearchEnv({}, { allowKeyAlias: true, envPath: envAliasOnly })).toEqual({ OPENROUTER_KEY: 'alias-secret' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pairs all-attempt retry costs, compares best text cache only on common items, and refuses fake savings on missing cost', () => {
    const base = {
      event: 'completion',
      run: 'r1',
      suite: 'S2-v3',
      model: 'google/gemini-4-hydrogen',
      effort: 'low',
      series: 1,
      status: 'success',
      technical_error: false,
      billing_status: 'confirmed',
      timings: { api_ms: 1000, logical_total_ms: 1050 },
      usage: { prompt_tokens: 5000, cached_tokens: 0, completion_tokens: 100, reasoning_tokens: 50 },
      score_details: { strict_exact: true, semantic_correct: true, format_valid: true },
    };
    const records = [
      // * Text-cold has ONLY Q1 ($0.005); Text-C2 has Q1 ($0.003) and Q2 ($0.003) -> on common item Q1, Text-C2 ($0.003) beats Text-cold ($0.005).
      { ...base, timestamp: '2026-12-05T10:00:01Z', attempt_id: 't1', item: 'Q1', arm: 'Text-cold', geometry: 'T0', cost: { actual_usd: 0.005 } },
      { ...base, timestamp: '2026-12-05T10:00:02Z', attempt_id: 'c1', item: 'Q1', arm: 'Text-C2', geometry: 'T0', cost: { actual_usd: 0.003 } },
      { ...base, timestamp: '2026-12-05T10:00:03Z', attempt_id: 'c2', item: 'Q2', arm: 'Text-C2', geometry: 'T0', cost: { actual_usd: 0.003 } },
      // * Image-G3T had a paid truncated retry ($0.004) BEFORE succeeding ($0.002) on Q1 -> all-attempt cost = $0.006, NOT $0.002!
      { ...base, timestamp: '2026-12-05T10:00:04Z', attempt_id: 'i1a', item: 'Q1', arm: 'Image-G3T', geometry: 'G3T', status: 'error', technical_error: true, error_type: 'truncated', cost: { actual_usd: 0.004 } },
      { ...base, timestamp: '2026-12-05T10:00:05Z', attempt_id: 'i1b', item: 'Q1', arm: 'Image-G3T', geometry: 'G3T', cost: { actual_usd: 0.002 } },
      { ...base, timestamp: '2026-12-05T10:00:06Z', attempt_id: 'r1', item: 'Q1', arm: 'Image-G3R', geometry: 'G3R', billing_status: 'estimated', cost: { actual_usd: null, estimated_usd: 0.01 } },
    ];
    const summary = summarizeV2(records);
    const vsC2 = summary.paired.find((p) => p.arm === 'Image-G3T' && p.baseline_arm === 'Text-C2');
    const vsCold = summary.paired.find((p) => p.arm === 'Image-G3T' && p.baseline_arm === 'Text-cold');
    const missingCost = summary.paired.find((p) => p.arm === 'Image-G3R' && p.baseline_arm === 'Text-C2');

    expect(vsC2.is_best_comparable_text_cache).toBe(true);
    expect(vsC2.best_text_common_items_n).toBe(1);
    expect(vsC2.arm_cost_usd).toBeCloseTo(0.006, 9);
    expect(vsC2.arm_final_success_cost_usd).toBeCloseTo(0.002, 9);
    expect(vsC2.net_savings_pct).toBeCloseTo(-100, 4);
    expect(vsCold.is_best_comparable_text_cache).toBe(false);
    expect(missingCost.cost_complete).toBe(false);
    expect(missingCost.net_savings_pct).toBeNull();
  });

  it('bounds v2 request reservation strictly above the historical 2B-003 overrun', () => {
    const est = estimateV2RequestCost({
      model: 'google/gemini-4-hydrogen',
      textCodepoints: 4557 + 200,
      messageCount: 1,
      imagePages: 21,
      maxTokens: 4096,
    });
    expect(est.vision_token_bound_per_page).toBe(V2_MIN_VISION_TOKENS_PER_PAGE);
    expect(est.estimated_max_usd).toBeGreaterThan(0.034341);
    expect(V2_HARD_MAX_USD).toBe(30.0);
    expect(V2_PATHS.ledger).toContain('raw-v2.jsonl');
  });
});
