import { isDeepStrictEqual } from 'node:util';
import { BATCH, DIRECT, PROMPT_BLOCKS } from './w2-repeat-plan.mjs';
import { batchUrl, directCells, directRequest, MODELS } from './w2-direct-plan.mjs';
import { directOutcome, pollable } from './w2-direct-measure.mjs';

const integer = (n) => Number.isSafeInteger(n) && n >= 0;
const fields = ['prompt_tokens', 'candidate_tokens', 'reasoning_tokens', 'tool_tokens', 'total_tokens', 'cached_tokens', 'image_tokens'];

function validBatch(batch, previous) {
  if (!batch || typeof batch.done !== 'boolean' || !['conflict', 'unknown', 'handle', 'inline'].includes(batch.binding)) return false;
  if (batch.name !== null) batchUrl(batch.name);
  if (previous && batch.name !== previous.batch.name) return false;
  if (batch.binding === 'inline' && (!batch.done || !batch.name || batch.state !== 'SUCCEEDED')) return false;
  return [null, 'PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED', 'UNSPECIFIED', 'other'].includes(batch.state);
}

export function validDirectResult(r, record) {
  const { reserve, result } = record;
  if (result && !pollable(result)) return false;
  if (r.event !== (result ? 'poll' : 'result') || !integer(r.sent_at) || r.sent_at < (result?.at ?? reserve.at)
      || !integer(r.at) || r.at < r.sent_at || !Number.isFinite(r.api_ms) || r.api_ms < 0
      || !(r.http_status === null || integer(r.http_status)) || typeof r.parsed !== 'boolean'
      || r.transport_accepted !== (r.http_status >= 200 && r.http_status < 300)
      || ![null, 'other', ...MODELS].includes(r.model_version)
      || ![null, 'other', 'priority', 'flex', 'standard', 'unspecified'].includes(r.service_tier)
      || typeof r.model_completed !== 'boolean' || typeof r.usage?.invalid !== 'boolean'
      || !fields.every((k) => r.usage[k] === null || integer(r.usage[k]))) return false;
  if (reserve.wave === BATCH ? !validBatch(r.batch, result) : r.batch !== null) return false;
  if (r.prompt_block_reason != null && r.prompt_block_reason !== 'other'
      && (!PROMPT_BLOCKS.includes(r.prompt_block_reason) || r.model_completed)) return false;
  if (r.model_completed && (!r.transport_accepted || !r.parsed || r.finish !== 'STOP'
      || (r.batch && r.batch.binding !== 'inline'))) return false;
  if (reserve.code ? !r.sandbox || !integer(r.sandbox.execution_parts) || !integer(r.sandbox.code_parts)
      || !['stdout_format', 'stdout_match', 'answer_format', 'answer_match', 'python', 'dependency_missing']
        .every((k) => typeof r.sandbox[k] === 'boolean') : r.sandbox !== null) return false;
  const expected = directOutcome(r, reserve);
  if (!Object.entries(expected).every(([k, v]) => isDeepStrictEqual(r[k], v))) return false;
  if (!r.model_completed || r.status === 'policy_stop') return r.score === null;
  if (typeof r.score?.valid !== 'boolean' || typeof r.score.exact !== 'boolean') return false;
  if (reserve.code) return r.score.valid === r.sandbox.answer_format
    && r.score.exact === (r.status === 'completed' && r.sandbox.stdout_match && r.sandbox.answer_match);
  return Array.isArray(r.score.field_matches) && r.score.field_matches.length === 5
    && r.score.field_matches.every((v) => typeof v === 'boolean')
    && r.score.exact === (r.score.valid && r.score.field_matches.every(Boolean));
}

export function recordDirect(record, row) {
  if (record.result) {
    record.submission ??= record.result;
    record.polls = (record.polls ?? 0) + 1;
  }
  record.result = row;
}

export function parseDirect(contents, wave, charged) {
  const records = new Map();
  const cells = directCells(wave);
  let nonce = null;
  let accounted = 0;
  for (const [i, line] of contents.slice(0, -1).split('\n').entries()) {
    const invalid = () => { throw new Error(`Invalid Google journal ${wave} at row ${i + 1}.`); };
    let row;
    try { row = JSON.parse(line); } catch { invalid(); }
    if (!row || row.wave !== wave || !integer(row.at)) invalid();
    if (!i) {
      if (row.event !== 'experiment' || row.version !== 1 || typeof row.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(row.nonce)) invalid();
      nonce = row.nonce;
      continue;
    }
    const cell = cells.find((c) => c.id === row.id);
    if (!cell) invalid();
    const record = records.get(cell.id);
    if (row.event === 'reserve') {
      const { audit } = directRequest(cell, nonce);
      if (record || accounted + audit.reserve_nusd > DIRECT.get(wave)
          || !isDeepStrictEqual(row, { event: 'reserve', wave, ...cell, ...audit, at: row.at })) invalid();
      records.set(cell.id, { reserve: row });
      accounted += audit.reserve_nusd;
    } else {
      if (!record || !validDirectResult(row, record)) invalid();
      const before = charged(record);
      recordDirect(record, row);
      accounted += charged(record) - before;
    }
  }
  return { records, preflights: new Map(), nonce, accounted };
}
