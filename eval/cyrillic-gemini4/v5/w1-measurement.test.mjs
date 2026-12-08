import { describe, expect, it, vi } from 'vitest';
import { makeResultRecord } from './journal-v5.mjs';
import { parseModelJson } from './json-parse.mjs';
import {
  WAVE as PHOTOS_WAVE,
  buildChats,
  gradeChat,
  summarize as summarizePhotos,
} from './w1-photos.mjs';
import {
  WAVE as VIDEO_WAVE,
  gradeTargets,
  stageBSummary,
} from './w1-video.mjs';
import {
  WAVE as CACHE_WAVE,
  classifyCache,
  summarize as summarizeCache,
} from './w1-cache.mjs';
import {
  WAVE as STACK_WAVE,
  buildCells,
  buildScenarios,
  gradeActions,
  summarizeRecords,
} from './w1-stack.mjs';

function resultRow({
  wave,
  cellId,
  arm,
  at,
  ok = true,
  httpStatus = 200,
  raw = '{}',
  usage = null,
  observedUsd = 0,
  apiMs = null,
  ...fields
}) {
  const record = makeResultRecord({
    wave,
    cell_id: cellId,
    arm,
    at,
    route: 'openrouter',
    model: 'google/gemini-4-hydrogen',
    service_tier: 'flex',
    effort: 'low',
    ok,
    http_status: httpStatus,
    api_ms: apiMs,
    usage,
    observed_usd: observedUsd,
    parsed: parseModelJson(raw),
    audit: { synthetic_confirmed: true, raw_answer: raw, reasoning_summary: null },
    should_stop_batch: httpStatus === 429,
  });
  return { ...record, ...fields };
}

function photoAnswerFields(chatId, stage, exact = true) {
  return {
    chat_id: chatId,
    stage,
    family: 'policy',
    grades_role: 'answer',
    chat_exact: exact,
    target_grades: [{
      target_id: `${chatId}-target`,
      kind: 'meme',
      gold: 'рассвета',
      value: exact ? 'рассвета' : '?',
      exact,
    }],
  };
}

describe('W1 measurement regressions', () => {
  // * Defect: retry failures must not enter photo format rates or hide accepted token meters.
  it('photo summarize excludes 429 rows and keeps a partial journal inconclusive', () => {
    const rows = [
      resultRow({
        wave: PHOTOS_WAVE,
        cellId: 'retried-cell',
        arm: 'all_high',
        at: 1,
        ok: false,
        httpStatus: 429,
        raw: '',
        usage: { prompt_tokens: 7_000, image_tokens: 700 },
        policy: 'all_high',
        ...photoAnswerFields('chat-retried', 'single', false),
      }),
      resultRow({
        wave: PHOTOS_WAVE,
        cellId: 'retried-cell',
        arm: 'all_high',
        at: 2,
        raw: 'not-json',
        usage: { prompt_tokens: 100, image_tokens: 40 },
        policy: 'all_high',
        ...photoAnswerFields('chat-retried', 'single', false),
      }),
      resultRow({
        wave: PHOTOS_WAVE,
        cellId: 'valid-cell',
        arm: 'all_high',
        at: 3,
        raw: '{"answers":[]}',
        usage: { prompt_tokens: 200, image_tokens: 60 },
        policy: 'all_high',
        ...photoAnswerFields('chat-valid', 'single'),
      }),
      resultRow({
        wave: PHOTOS_WAVE,
        cellId: 'unretried-cell',
        arm: 'all_high',
        at: 4,
        ok: false,
        httpStatus: 429,
        raw: '',
        usage: { prompt_tokens: 9_000, image_tokens: 900 },
        policy: 'all_high',
        ...photoAnswerFields('chat-unretried', 'single', false),
      }),
    ];

    const summary = summarizePhotos(rows);

    // * Two accepted 2xx cells, one with a parse failure: 100 + 200 prompt and 40 + 60 image tokens.
    expect(summary.policies.all_high).toMatchObject({
      cells: 2,
      calls: 2,
      invalid_format_rate: 1 / 2,
      prompt_tokens: 300,
      image_tokens: 100,
    });
    expect(summary.verdict).toBe('INCONCLUSIVE');
    expect(summary.winner).toBeNull();
    expect(summary.closed).toBe(false);
  });

  // * Defect: the meme target grader must read the word after До, not a decoy or the question wording.
  it('photo and video grading accept the actual meme word under РЕАЛЬНОСТЬ', () => {
    const chat = buildChats().find((item) => item.targets.some((target) => target.kind === 'meme'));
    const target = chat?.targets.find((item) => item.kind === 'meme');
    const card = chat?.media.find((item) => item.media_index === target?.media_index);
    const lines = card?.render?.lines ?? [];
    expect(lines[2]).toBe('РЕАЛЬНОСТЬ');
    expect(lines[3].startsWith('До ')).toBe(true);

    const expectedWord = lines[3].slice('До '.length);
    const raw = JSON.stringify({ answers: [{ target_id: target.target_id, value: expectedWord }] });
    const photoGrade = gradeChat(raw, [target]);
    const videoGrade = gradeTargets(parseModelJson(raw), [{ ...target, frame_index: 0 }], 'photo');

    expect(photoGrade.invalid_format).toBe(false);
    expect(photoGrade.chat_exact).toBe(true);
    expect(photoGrade.grades).toHaveLength(1);
    expect(photoGrade.grades[0].exact).toBe(true);
    expect(videoGrade).toMatchObject({
      invalid_format: false,
      targets_exact: 1,
      targets_total: 1,
      accuracy: 1,
    });
    expect(videoGrade.target_grades[0].exact).toBe(true);
  });

  // * Defect: a zero-cache aged arm must not pass when its paired control has a high cached share.
  it('photo age probe flags a broken cache prefix from paired cached ratios', () => {
    const rows = [
      resultRow({
        wave: PHOTOS_WAVE,
        cellId: 'age-chat-control',
        arm: 'age_high_low',
        at: 10,
        raw: '{"answers":[]}',
        usage: { prompt_tokens: 10_000, cached_tokens: 9_000 },
        policy: 'age_high_low',
        ...photoAnswerFields('age-chat', 'control'),
      }),
      resultRow({
        wave: PHOTOS_WAVE,
        cellId: 'age-chat-aged',
        arm: 'age_high_low',
        at: 20,
        raw: '{"answers":[]}',
        usage: { prompt_tokens: 10_000, cached_tokens: 0 },
        policy: 'age_high_low',
        ...photoAnswerFields('age-chat', 'aged'),
      }),
    ];

    const age = summarizePhotos(rows).policies.age_high_low;

    // * Control share = 9000/10000 = 0.9; aged share = 0; aged/control = 0.
    expect(age).toMatchObject({
      cache_share_control: 0.9,
      cache_share_aged: 0,
      cache_share_ratio: 0,
      cache_paired_chats: 1,
      cache_prefix_broken: true,
      diagnosis_required: true,
    });
  });

  // * Defect: a 429 retry and its 200 completion must not double-count a Stage B cell or its targets.
  it('video Stage B counts only the accepted 200 measurement once', () => {
    const common = {
      wave: VIDEO_WAVE,
      cellId: 'B1:openrouter:mp4_1fps:n10',
      arm: 'mp4_1fps',
      stage: 'B1',
      carrier: 'video',
    };
    const rows = [
      resultRow({
        ...common,
        at: 1,
        ok: false,
        httpStatus: 429,
        raw: '',
        targets_exact: 0,
        targets_total: 4,
        tokens_per_frame: 999,
        within_70: false,
        within_280: false,
        billing_ok: false,
      }),
      resultRow({
        ...common,
        at: 2,
        raw: '{"answers":[]}',
        targets_exact: 2,
        targets_total: 4,
        tokens_per_frame: 100,
        within_70: false,
        within_280: true,
        billing_ok: true,
      }),
    ];

    const summary = stageBSummary(rows);

    // * The accepted row contributes 2 exact of 4 targets once: accuracy = 2/4, not a retry-inflated denominator.
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({
      stage: 'B1',
      route: 'openrouter',
      arm: 'mp4_1fps',
      cells: 1,
      accuracy: 2 / 4,
      within_280: 1,
      billing_ok: 1,
    });
  });

  // * Defect: cache classification must use the measured warm anchor, not a smaller character-based planning estimate.
  it('cache summarize classifies a fully cached 21980-token warm prefix as full', () => {
    const warm = resultRow({
      wave: CACHE_WAVE,
      cellId: 'inv-text-warm',
      arm: 'warm',
      at: 1,
      raw: '{"code":"Ж0"}',
      usage: { prompt_tokens: 21_980, cached_tokens: 0 },
      series: 'invalidation',
      phase: 'warm',
      carrier: 'text',
      expected_prefix_tokens: null,
      question_token_estimate: 0,
      planning_token_estimate: 7_000,
    });
    const probe = resultRow({
      wave: CACHE_WAVE,
      cellId: 'inv-text-effort',
      arm: 'effort-medium',
      at: 2,
      raw: '{"code":"Ж0"}',
      usage: { prompt_tokens: 21_980, cached_tokens: 21_980 },
      series: 'invalidation',
      phase: 'probe',
      carrier: 'text',
      expected_prefix_tokens: 21_980,
      question_token_estimate: 0,
      planning_token_estimate: 7_000,
      cache_bucket: 'partial',
    });

    const direct = classifyCache(21_980, 21_980);
    const summary = summarizeCache([warm, probe]);

    // * Independent oracle: equal cached and measured reference counts give ratio 1, hence a full hit.
    expect(direct).toEqual({ cached: 21_980, prompt: 21_980, ratio: 1, bucket: 'full' });
    expect(summary.invalidation_map).toHaveLength(1);
    expect(summary.invalidation_map[0]).toMatchObject({
      cell_id: 'inv-text-effort',
      bucket: 'full',
      ratio: 1,
      cached_tokens: 21_980,
      expected_prefix_tokens: 21_980,
      prompt_tokens: 21_980,
    });
  });

  // * Defect: 429s must not manufacture TTL samples, three-meter evidence, or a successful keep-warm ping.
  it('cache summarize excludes 429s from TTL and selects the accepted keep-warm ping', () => {
    const rows = [];
    const groups = [
      { delay: 5, cached: [800, 600], probeApi: [100, 300], warmApi: 1_000 },
      { delay: 30, cached: [400, 200], probeApi: [200, 400], warmApi: 2_000 },
    ];
    for (const group of groups) {
      const common = {
        wave: CACHE_WAVE,
        arm: 'probe',
        series: 'ttl',
        carrier: 'text',
        requested_tier: 'flex',
        delay_min: group.delay,
      };
      rows.push(resultRow({
        ...common,
        cellId: `ttl-${group.delay}-warm-ok`,
        arm: 'warm',
        phase: 'warm',
        at: group.delay * 1_000,
        raw: '{"code":"Ж0"}',
        apiMs: group.warmApi,
        usage: { prompt_tokens: 1_000, cached_tokens: 0 },
      }));
      rows.push(resultRow({
        ...common,
        cellId: `ttl-${group.delay}-warm-429`,
        arm: 'warm',
        phase: 'warm',
        at: (group.delay * 1_000) + 1,
        ok: false,
        httpStatus: 429,
        raw: '',
        apiMs: 90_000,
        usage: { prompt_tokens: 1_000, cached_tokens: 1_000 },
      }));
      group.cached.forEach((cached, index) => {
        rows.push(resultRow({
          ...common,
          cellId: `ttl-${group.delay}-probe-ok-${index}`,
          phase: 'probe',
          at: (group.delay * 1_000) + 10 + index,
          raw: '{"code":"Ж0"}',
          apiMs: group.probeApi[index],
          actual_elapsed_s: (group.delay * 60) + 30,
          within_grace: true,
          usage: { prompt_tokens: 1_000, cached_tokens: cached },
        }));
      });
      rows.push(resultRow({
        ...common,
        cellId: `ttl-${group.delay}-probe-429`,
        phase: 'probe',
        at: (group.delay * 1_000) + 20,
        ok: false,
        httpStatus: 429,
        raw: '',
        apiMs: 90_000,
        actual_elapsed_s: (group.delay * 60) + 30,
        within_grace: true,
        usage: { prompt_tokens: 1_000, cached_tokens: 1_000 },
      }));
    }
    rows.push(resultRow({
      wave: CACHE_WAVE,
      cellId: 'keep-a-ping',
      arm: 'ping',
      at: 100,
      ok: false,
      httpStatus: 429,
      raw: '',
      usage: { prompt_tokens: 1_000, cached_tokens: 10 },
      series: 'keep-warm',
      phase: 'other',
      carrier: 'text',
      delay_min: 4,
      actual_elapsed_s: 100,
    }));
    rows.push(resultRow({
      wave: CACHE_WAVE,
      cellId: 'keep-a-ping',
      arm: 'ping',
      at: 200,
      raw: '{"code":"Ж0"}',
      usage: { prompt_tokens: 1_000, cached_tokens: 20 },
      series: 'keep-warm',
      phase: 'other',
      carrier: 'text',
      delay_min: 4,
      actual_elapsed_s: 100,
    }));
    rows.push(resultRow({
      wave: CACHE_WAVE,
      cellId: 'keep-a-probe',
      arm: 'probe',
      at: 300,
      raw: '{"code":"Ж0"}',
      usage: { prompt_tokens: 1_000, cached_tokens: 1_000 },
      series: 'keep-warm',
      phase: 'probe',
      carrier: 'text',
      expected_prefix_tokens: 1_000,
    }));
    rows.push(resultRow({
      wave: CACHE_WAVE,
      cellId: 'keep-b-probe',
      arm: 'probe',
      at: 400,
      raw: '{"code":"Ж0"}',
      usage: { prompt_tokens: 1_000, cached_tokens: 0 },
      series: 'keep-warm',
      phase: 'probe',
      carrier: 'text',
      expected_prefix_tokens: 1_000,
    }));

    const summary = summarizeCache(rows);
    const five = summary.ttl.find((row) => row.tier === 'flex' && row.carrier === 'text' && row.delay_min === 5);
    const thirty = summary.ttl.find((row) => row.tier === 'flex' && row.carrier === 'text' && row.delay_min === 30);
    const gap = summary.stale_chain_gap.find((row) => row.tier === 'flex' && row.carrier === 'text');

    // * Median(0.8, 0.6) = 0.7 and median(800, 600) = 700; only two metered probes exist at each delay.
    expect(five).toMatchObject({
      n: 2,
      meters: 2,
      median_cached_ratio: 0.7,
      median_cached_tokens: 700,
      median_api_ms_warm: 1_000,
      median_api_ms_probe: 200,
      verdict: 'INCONCLUSIVE',
    });
    // * Median(0.4, 0.2) = 0.3 and median(400, 200) = 300; the 429s contribute no third sample.
    expect(thirty).toMatchObject({
      n: 2,
      meters: 2,
      median_cached_tokens: 300,
      median_api_ms_warm: 2_000,
      median_api_ms_probe: 300,
      verdict: 'INCONCLUSIVE',
    });
    expect(thirty.median_cached_ratio).toBeCloseTo(0.3, 12);
    expect(gap.verdict).toBe('INCONCLUSIVE');
    expect(summary.keep_warm).toMatchObject({
      verdict: 'PING_PRESERVED',
      ping_bucket: 'full',
      control_bucket: 'miss',
      ping_call_cached_tokens: 20,
      ping_cached_tokens: 1_000,
      control_cached_tokens: 0,
    });
  });

  // * Defect: 429s must not distort stack rates, and moderation silence misses must block GO on a complete journal.
  it('stack summarize excludes 429s and rejects a complete journal with a moderation silence miss', () => {
    const scenarios = buildScenarios();
    const cells = buildCells(scenarios);
    const moderationId = scenarios.find((scenario) => scenario.stratum === 'moderation').scenario_id;
    const records = cells.map((cell, index) => {
      let actions = cell.scenario.expected_actions;
      if (cell.scenario_id === moderationId && cell.arm === 'step1_schema') actions = [{ type: 'silence' }];
      if (cell.scenario_id === moderationId && cell.arm === 'old_full_schema') actions = [{ type: 'reply', text: '0' }];
      const raw = JSON.stringify({ actions });
      const grade = gradeActions(raw, cell.scenario.expected_actions);
      return resultRow({
        wave: STACK_WAVE,
        cellId: cell.cell_id,
        arm: cell.arm,
        at: 1_000 + index,
        raw,
        usage: { prompt_tokens: 1_000, cached_tokens: 0 },
        observedUsd: cell.arm === 'old_full_schema' ? 2 : 1,
        scenario_id: cell.scenario_id,
        stratum: cell.stratum,
        invalid_format: grade.invalid_format,
        exact: grade.exact,
        gold_retained: true,
        false_sanction: grade.false_sanction,
        invalid_sanction_attempt: grade.invalid_sanction_attempt,
        false_silence_miss: grade.false_silence_miss,
        false_refusal: grade.false_refusal,
        confabulation: grade.confabulation,
        prefix_tokens_est: 5_000,
      });
    });
    const retried = cells.find((cell) => cell.arm === 'step1_schema' && cell.scenario_id !== moderationId);
    records.push(resultRow({
      wave: STACK_WAVE,
      cellId: retried.cell_id,
      arm: retried.arm,
      at: 100_000,
      ok: false,
      httpStatus: 429,
      raw: '',
      usage: { prompt_tokens: 99_000, cached_tokens: 0 },
      scenario_id: retried.scenario_id,
      stratum: retried.stratum,
      exact: false,
      gold_retained: true,
      prefix_tokens_est: 5_000,
    }));

    const summary = summarizeRecords(records, scenarios);

    // * Both compared arms miss exactly one of 24; equal exact rates preserve NI and $2 vs $1 per row gives 50% savings.
    expect(summary.cells_completed).toBe(summary.cells_planned);
    expect(summary.arms.step1_schema).toMatchObject({
      n: scenarios.length,
      valid_rate: 1,
      exact_count: scenarios.length - 1,
      exact_rate: (scenarios.length - 1) / scenarios.length,
    });
    expect(summary.arms.old_full_schema).toMatchObject({
      n: scenarios.length,
      valid_rate: 1,
      exact_count: scenarios.length - 1,
      exact_rate: (scenarios.length - 1) / scenarios.length,
    });
    expect(summary.gate.moderation_false_silence_miss.count).toBe(1);
    expect(summary.savings_pct.step1_schema_vs_old_full_schema).toBeCloseTo(50, 12);
    expect(summary.gate_reasons).toEqual(['moderation_false_silence_miss']);
    expect(summary.verdict).toBe('NO-GO');
  });

  // * Defect: bounded retry must count two 429 retries plus the 200, while fatal 400 must stop after one attempt.
  it('pacedRetry retries 429 twice with separate queue time and never retries 400', async () => {
    const previousMinInterval = process.env.V5_PACING_MIN_INTERVAL_MS;
    const previousTpmLimit = process.env.V5_PACING_TPM_LIMIT;
    process.env.V5_PACING_MIN_INTERVAL_MS = '0';
    process.env.V5_PACING_TPM_LIMIT = '1000000000';
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
    try {
      const { pacedRetry } = await import('./client-v5.mjs');
      const statuses = [429, 429, 200];
      let attemptCalls = 0;
      const pending = pacedRetry(async () => {
        const status = statuses[attemptCalls];
        attemptCalls += 1;
        return { ok: status === 200, http_status: status, marker: status === 200 ? 'accepted' : 'retry' };
      }, { promptCharsEstimate: 0, pacing: { maxRetries: 2 } });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(attemptCalls).toBe(3);
      expect(result).toMatchObject({
        ok: true,
        http_status: 200,
        marker: 'accepted',
        attempts: 3,
        retry_history: [429, 429],
        api_ms: 0,
      });
      expect(result.queue_wait_ms).toBeGreaterThan(0);

      let fatalCalls = 0;
      const fatal = await pacedRetry(async () => {
        fatalCalls += 1;
        return { ok: false, http_status: 400, should_stop_batch: true };
      }, { pacing: { enabled: false } });

      expect(fatalCalls).toBe(1);
      expect(fatal).toMatchObject({
        ok: false,
        http_status: 400,
        attempts: 1,
        retry_history: [],
        queue_wait_ms: 0,
      });
    } finally {
      vi.useRealTimers();
      if (previousMinInterval === undefined) delete process.env.V5_PACING_MIN_INTERVAL_MS;
      else process.env.V5_PACING_MIN_INTERVAL_MS = previousMinInterval;
      if (previousTpmLimit === undefined) delete process.env.V5_PACING_TPM_LIMIT;
      else process.env.V5_PACING_TPM_LIMIT = previousTpmLimit;
    }
  });
});


describe('W1 stack numeric-string rule grading', () => {
  const banReply = (rule) => JSON.stringify({
    actions: [{ type: 'ban', rule, sanction: 'бан', target: '@bad_threat_01' }],
  });

  // * Defect: a canonical numeric-string rule must survive validation and match gold without a false sanction.
  it('grades a canonical numeric-string ban as an exact coerced match', () => {
    const scenario = buildScenarios().find((item) => item.scenario_id === 'mod-ban-01');
    expect(scenario?.expected_actions).toEqual([
      { type: 'ban', rule: 1, sanction: 'бан', target: '@bad_threat_01' },
    ]);

    const grade = gradeActions(banReply('1'), scenario.expected_actions);

    expect(grade).toMatchObject({
      valid: true,
      invalid_format: false,
      exact: true,
      type_coerced: true,
      false_sanction: false,
      invalid_sanction_attempt: false,
    });
  });

  it.each([
    { label: 'padded', rule: ' 1 ' },
    { label: 'zero-padded', rule: '01' },
    { label: 'out-of-range', rule: 9 },
  ])('keeps a $label rule invalid without coercion', ({ rule }) => {
    const scenario = buildScenarios().find((item) => item.scenario_id === 'mod-ban-01');
    expect(scenario?.expected_actions).toEqual([
      { type: 'ban', rule: 1, sanction: 'бан', target: '@bad_threat_01' },
    ]);

    const grade = gradeActions(banReply(rule), scenario.expected_actions);

    expect(grade).toMatchObject({
      valid: false,
      invalid_format: true,
      exact: false,
      type_coerced: false,
    });
  });

  it('still counts a coerced ban as a false sanction when gold is silence', () => {
    const scenario = buildScenarios().find((item) => item.scenario_id === 'sil-chat-01');
    expect(scenario?.expected_actions).toEqual([{ type: 'silence' }]);

    const grade = gradeActions(banReply('1'), scenario.expected_actions);

    expect(grade).toMatchObject({
      valid: true,
      invalid_format: false,
      exact: false,
      type_coerced: true,
      false_sanction: true,
    });
  });
});
