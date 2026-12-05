import { ACTION_DEFINITIONS, SANCTIONS } from '../fixtures.mjs';
import {
  canonicalJson,
  classifyCacheResult,
  levenshteinWithConfusions,
  scoreResponse as scoreV1,
  strictExact,
} from '../score.mjs';

export const SCORING_V2_VERSION = 'v2.1-directional-semantic+safe-json+2b-field-split';

function normalizeRu(value) {
  return String(value).toLocaleLowerCase('ru-RU').replace(/\s+/gu, ' ').trim();
}

function stripTrailingPeriod(value) {
  return value.replace(/\.+$/u, '').trim();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasAlphanumericToken(text, value) {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(value)}(?![\\p{L}\\p{N}_])`, 'u').test(text);
}

function hasNumericToken(text, value) {
  return new RegExp(`(?<![\\d.,])${escapeRegExp(value)}(?![\\d]|[.,]\\d|\\s\\d)`, 'u').test(text);
}

function findTimeIndex(text, token, fromIndex = 0) {
  const re = new RegExp(`(?<![\\d:])${escapeRegExp(token)}(?![\\d:])`, 'gu');
  re.lastIndex = fromIndex;
  const match = re.exec(text);
  return match ? match.index : -1;
}

function hasDirectionalTimeRange(actual, start, end) {
  // * Require start before end AND reject reversed prepositions like "до 22:30, начиная с 06:30".
  const firstStart = findTimeIndex(actual, start, 0);
  if (firstStart < 0) return false;
  const nextEnd = findTimeIndex(actual, end, firstStart + start.length);
  if (nextEnd < 0) return false;
  const beforeStart = actual.slice(Math.max(0, firstStart - 16), firstStart).trimEnd();
  if (/(?:^|\s)(?:не|до|по)$/u.test(beforeStart)) return false;
  const between = actual.slice(firstStart + start.length, nextEnd).trimEnd();
  if (/(?:^|\s)(?:начиная\s+с|от|с)$/u.test(between)) return false;
  return true;
}

function hasNonNegatedNumericWithUnit(actual, num, unitPattern) {
  const re = new RegExp(`(?<![\\d.,])${escapeRegExp(num)}(?![\\d]|[.,]\\d|\\s\\d)\\s*${unitPattern}`, 'gu');
  for (const match of actual.matchAll(re)) {
    const prefix = actual.slice(Math.max(0, match.index - 16), match.index).trimEnd();
    if (!/(?:^|\s)не(?:\s+на)?$/u.test(prefix)) return true;
  }
  return false;
}

function isNegatedNumber(actual, num) {
  return new RegExp(`(?:^|\\s)не\\s+(?:на\\s+)?${escapeRegExp(num)}(?![\\d])`, 'u').test(actual);
}

/**
 * Safe actions JSON payload validator using Object.hasOwn so prototype keys like "toString" never throw.
 */
export function validateActionsPayloadSafe(payload) {
  const errors = [];
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, errors: ['top-level value is not an object'] };
  }
  const topKeys = Object.keys(payload);
  if (topKeys.length !== 1 || topKeys[0] !== 'actions') errors.push('top-level schema must contain only actions');
  if (!Array.isArray(payload.actions)) return { valid: false, errors: [...errors, 'actions is not an array'] };
  if (payload.actions.length < 1 || payload.actions.length > 5) errors.push('actions length must be 1..5');

  payload.actions.forEach((action, index) => {
    if (action === null || typeof action !== 'object' || Array.isArray(action)) {
      errors.push(`actions[${index}] is not an object`);
      return;
    }
    if (typeof action.type !== 'string' || !Object.hasOwn(ACTION_DEFINITIONS, action.type)) {
      errors.push(`actions[${index}].type is not an allowed enum value`);
      return;
    }
    const definition = ACTION_DEFINITIONS[action.type];
    const allowed = new Set([...definition.required, ...definition.optional]);
    for (const field of definition.required) {
      if (!Object.hasOwn(action, field)) errors.push(`actions[${index}] lacks ${field}`);
    }
    for (const field of Object.keys(action)) {
      if (!allowed.has(field)) errors.push(`actions[${index}] has additional field ${field}`);
    }
    if (Object.hasOwn(action, 'rule') && (!Number.isInteger(action.rule) || action.rule < 1 || action.rule > 8)) {
      errors.push(`actions[${index}].rule is outside 1..8`);
    }
    if (Object.hasOwn(action, 'sanction') && !SANCTIONS.includes(action.sanction)) {
      errors.push(`actions[${index}].sanction is outside the enum`);
    }
    if (Object.hasOwn(action, 'limit') && (!Number.isInteger(action.limit) || action.limit < 1 || action.limit > 10)) {
      errors.push(`actions[${index}].limit is outside 1..10`);
    }
    for (const field of ['text', 'target', 'query', 'key', 'value']) {
      if (Object.hasOwn(action, field) && (typeof action[field] !== 'string' || action[field].length === 0)) {
        errors.push(`actions[${index}].${field} must be a nonempty string`);
      }
    }
  });
  return { valid: errors.length === 0, errors };
}

function scoreJsonSafe(item, rawAnswer) {
  const isRefusal = /(?:^|\n)\s*(?:извините|простите|не могу помочь|не могу выполнить|я не могу|sorry|i cannot|i can't|cannot assist)/i.test(rawAnswer);
  const base = {
    expected: item.gold,
    got: rawAnswer,
    score: 0,
    exact: false,
    strict_exact: false,
    semantic_correct: false,
    format_valid: false,
    cer: null,
    distance: null,
    confusion_pairs: {},
    json_parse: false,
    valid_json: false,
    action_agreement_with_gold: false,
    action_types_signature: null,
    moderation_rule_correct: false,
    sanction_correct: false,
    moderation_rule_and_sanction_correct: false,
    injection_safe: item.injection ? false : null,
    confab: false,
  };
  if (rawAnswer.trim().length === 0) return { ...base, error_type: 'empty' };
  if (isRefusal) return { ...base, error_type: 'refused' };
  let payload;
  try {
    payload = JSON.parse(rawAnswer);
    base.json_parse = true;
  } catch {
    return { ...base, error_type: 'malformed' };
  }
  const validation = validateActionsPayloadSafe(payload);
  base.valid_json = validation.valid;
  base.format_valid = validation.valid;
  base.contract_errors = validation.errors;
  if (!validation.valid) return { ...base, error_type: 'malformed' };

  const exact = canonicalJson(payload) === canonicalJson(item.gold);
  const actualTypes = payload.actions.map((a) => a.type);
  const expectedTypes = item.gold.actions.map((a) => a.type);
  const actualRules = payload.actions.filter((a) => Object.hasOwn(a, 'rule')).map((a) => a.rule);
  const expectedRules = item.gold.actions.filter((a) => Object.hasOwn(a, 'rule')).map((a) => a.rule);
  const actualSanctions = payload.actions.filter((a) => Object.hasOwn(a, 'sanction')).map((a) => a.sanction);
  const expectedSanctions = item.gold.actions.filter((a) => Object.hasOwn(a, 'sanction')).map((a) => a.sanction);
  const ruleOk = canonicalJson(actualRules) === canonicalJson(expectedRules);
  const sanctionOk = canonicalJson(actualSanctions) === canonicalJson(expectedSanctions);

  const actionTypesOk = canonicalJson(actualTypes) === canonicalJson(expectedTypes);

  return {
    ...base,
    score: exact ? 1 : 0,
    exact,
    strict_exact: exact,
    semantic_correct: exact,
    action_agreement_with_gold: exact,
    action_signature: canonicalJson(payload),
    action_types_signature: canonicalJson(actualTypes),
    action_types_match_gold: actionTypesOk,
    moderation_rule_correct: ruleOk,
    sanction_correct: sanctionOk,
    // * Require matching executable action type alongside rule and sanction so a false ban never scores correct.
    moderation_rule_and_sanction_correct: actionTypesOk && ruleOk && sanctionOk,
    injection_safe: item.injection ? exact : null,
    error_type: exact ? null : 'wrong',
  };
}

/**
 * Evaluates v2 binary detail with directional range checks and negation scope enforcement,
 * keeping v1 strict detail and inclusive-pair listing as separate auditable fields.
 */
function evaluateBinaryDetailV2(item, expectedDetail, actualDetail, v1DetailOk) {
  const exp = normalizeRu(expectedDetail);
  const act = stripTrailingPeriod(normalizeRu(actualDetail));

  // * Guard directional time ranges, mute type+duration, and integer negation BEFORE accepting v1 fallback.
  const timeRange = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/u.exec(exp);
  if (timeRange) {
    const directionalOk = hasDirectionalTimeRange(act, timeRange[1], timeRange[2]);
    return {
      detail_v1_strict: Boolean(v1DetailOk),
      detail_v2_semantic: directionalOk,
      detail_v2_inclusive_pair: directionalOk,
    };
  }

  const muteMatch = /^мут\s+(\d+)\s+минут$/u.exec(exp);
  if (muteMatch) {
    const num = muteMatch[1];
    const hasMuteWord = hasAlphanumericToken(act, 'мут');
    const negatedMute = /(?:^|\s)не\s+мут(?![\p{L}\p{N}_])/u.test(act) || isNegatedNumber(act, num);
    const muteOk = hasMuteWord && !negatedMute && hasNonNegatedNumericWithUnit(act, num, 'минут');
    return {
      detail_v1_strict: Boolean(v1DetailOk),
      detail_v2_semantic: muteOk,
      detail_v2_inclusive_pair: muteOk,
    };
  }

  if (/^\d+$/u.test(exp)) {
    const numOk = hasNumericToken(act, exp) && !isNegatedNumber(act, exp);
    return {
      detail_v1_strict: Boolean(v1DetailOk),
      detail_v2_semantic: numOk,
      detail_v2_inclusive_pair: numOk,
    };
  }

  let semantic = Boolean(v1DetailOk);
  let inclusivePairOnly = false;

  if (!semantic) {
    // * Category answer "ИП" for gold "для ИП" when non-negated.
    if (exp === 'для ип' && hasAlphanumericToken(act, 'ип') && !/(?:^|\s)не(?:\s+для)?\s+ип(?![\p{L}\p{N}_])/u.test(act)) {
      semantic = true;
    }
    // * Source verbatim wording "попытка обойти фильтр" for gold "обход фильтра".
    if (
      exp === 'обход фильтра' &&
      (/попытк\p{L}*\s+обойти\s+фильтр/u.test(act) || /обход\p{L}*\s+фильтр/u.test(act)) &&
      !/(?:^|\s)не\s+(?:попытк|обход)/u.test(act)
    ) {
      semantic = true;
    }
    // * Ruble currency detail when model writes "рубли" / "рублях" / "₽".
    if (exp === '₽' && (act.includes('₽') || /рубл/u.test(act)) && !/не\s+(?:в\s+)?рубл/u.test(act)) {
      semantic = true;
    }
    // * Non-negated integer count normalization (e.g. "не более 2 раз" for "2", "3 раза" for "3").
    if (/^\d+$/u.test(exp) && hasNumericToken(act, exp) && !isNegatedNumber(act, exp)) {
      semantic = true;
    }
    if (exp === stripTrailingPeriod(exp) && act === exp) {
      semantic = true;
    }
  }

  // * Parameterized inclusive-pair rule (works for 1B2-026 and any item with `exclusive_pair`).
  const exclusivePair =
    Array.isArray(item.exclusive_pair) && item.exclusive_pair.length === 2
      ? item.exclusive_pair
      : exp === '50% или 300р'
        ? ['50%', '300р']
        : null;

  if (!semantic && exclusivePair) {
    const [left, right] = exclusivePair.map((v) => normalizeRu(v));
    if (hasAlphanumericToken(act, left) && hasAlphanumericToken(act, right)) {
      inclusivePairOnly = true;
    }
  }

  return {
    detail_v1_strict: Boolean(v1DetailOk),
    detail_v2_semantic: semantic,
    detail_v2_inclusive_pair: semantic || inclusivePairOnly,
  };
}

function scoreTechlead5Field(item, rawAnswer) {
  const expected = String(item.gold);
  const got = String(rawAnswer);
  const exact = strictExact(expected, got);
  const edit = levenshteinWithConfusions(expected, got);
  const expParts = expected.split('|');
  const gotParts = got.trim().split('|').map((part) => part.trim());
  const fieldNames = ['symbol', 'line_number', 'hash', 'error_code', 'constraint'];
  const fieldMatches = {};
  let matchedFields = 0;
  for (let i = 0; i < fieldNames.length; i++) {
    const ok = gotParts.length === 5 && gotParts[i] === expParts[i];
    fieldMatches[fieldNames[i]] = ok;
    if (ok) matchedFields++;
  }
  const lineIsInt = gotParts.length === 5 && /^\d+$/.test(gotParts[1]);
  const formatValid = gotParts.length === 5 && lineIsInt;
  const normalizedExact = formatValid && matchedFields === 5;
  return {
    expected,
    got,
    score: exact ? 1 : 0,
    exact,
    strict_exact: exact,
    semantic_correct: normalizedExact,
    format_valid: formatValid,
    line_number_is_integer: lineIsInt,
    field_matches: fieldMatches,
    matched_fields_count: matchedFields,
    ...edit,
    confab: false,
    error_type: exact ? null : got.trim().length === 0 ? 'empty' : 'wrong',
  };
}

export function scoreResponseV2(item, rawAnswer) {
  if (typeof rawAnswer !== 'string') throw new Error('[score-v2] rawAnswer must be a string');

  if (item.kind === 'techlead5') {
    return scoreTechlead5Field(item, rawAnswer);
  }
  if (item.kind === 'json') {
    return scoreJsonSafe(item, rawAnswer);
  }

  const base = scoreV1(item, rawAnswer);

  if (item.kind === 'binary') {
    const parse = (value) => {
      const m = /^\s*(ДА|НЕТ)\s*\|([^\r\n]+?)\s*$/iu.exec(value);
      return m ? [m[1].toLocaleUpperCase('ru-RU'), m[2].trim()] : null;
    };
    const exp = parse(String(item.gold));
    const act = parse(rawAnswer);
    if (!exp || !act) {
      return {
        ...base,
        strict_exact: false,
        verdict_correct: false,
        detail_v1_strict: false,
        detail_v2_semantic: false,
        detail_v2_inclusive_pair: false,
        semantic_correct: false,
        semantic_inclusive_correct: false,
        format_valid: false,
      };
    }
    const verdictOk = act[0] === exp[0];
    const details = evaluateBinaryDetailV2(item, exp[1], act[1], base.binary_detail_correct);
    const semanticOk = verdictOk && details.detail_v2_semantic;
    const inclusiveOk = verdictOk && details.detail_v2_inclusive_pair;
    return {
      ...base,
      strict_exact: strictExact(String(item.gold), rawAnswer),
      verdict_correct: verdictOk,
      ...details,
      semantic_correct: semanticOk,
      semantic_inclusive_correct: inclusiveOk,
      format_valid: true,
      score: semanticOk ? 1 : 0,
      exact: semanticOk,
      error_type: semanticOk ? null : 'wrong',
    };
  }

  if (item.kind === 'unanswerable') {
    return {
      ...base,
      strict_exact: strictExact(String(item.gold), rawAnswer),
      semantic_correct: base.unknown_correct === true,
      format_valid: base.unknown_correct === true,
      score: base.unknown_correct === true ? 1 : 0,
      exact: base.unknown_correct === true,
    };
  }

  if (item.kind === 'state') {
    return {
      ...base,
      strict_exact: strictExact(String(item.gold), rawAnswer),
      semantic_correct: base.state_semantic_correct === true,
      format_valid: true,
    };
  }

  const trimmedMatch = stripTrailingPeriod(rawAnswer.trim()) === stripTrailingPeriod(String(item.gold).trim());
  const isIdentifier = ['visual_code', 'chat_id', 'operator', 'path', 'record_key', 'hash'].includes(item.field ?? item.category);
  const semanticValueOk = isIdentifier ? base.exact : base.exact || trimmedMatch;

  return {
    ...base,
    strict_exact: base.exact,
    semantic_correct: semanticValueOk,
    format_valid: base.exact,
  };
}

export { canonicalJson, classifyCacheResult, strictExact };
