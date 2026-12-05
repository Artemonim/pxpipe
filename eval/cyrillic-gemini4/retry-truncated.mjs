import { estimateRequestCost } from './budget.mjs';

export function isTechnicalTruncated(record) {
  return record.technical_error === true && (record.error_type === 'truncated' || record.code === 'truncated');
}

function matchesTruncatedJob(record, job) {
  return isTechnicalTruncated(record) &&
    record.phase === job.phase && record.suite === job.suite && record.item === job.item.id &&
    record.model === job.model && record.effort === job.effort && record.arm === job.arm &&
    record.geometry === job.geometry && (record.codec ?? 'png') === job.codec && (record.api ?? 'chat') === job.api;
}

/** Apply explicit durable evidence without reading the ledger or performing I/O. */
export function applyTruncatedRetries(jobs, records) {
  let changed = 0;
  for (const job of jobs) {
    const previous = records.findLast((record) => matchesTruncatedJob(record, job));
    if (!previous || job.maxTokens >= 8192) continue;
    const previousMaxTokens = job.maxTokens;
    job.maxTokens = Math.min(8192, job.maxTokens * 2);
    if (job.maxTokens === previousMaxTokens) continue;
    job.retryTruncated = true;
    job.previousMaxTokens = previousMaxTokens;
    job.reservation = estimateRequestCost({
      model: job.model, textTokenUpperBound: job.textTokenUpperBound,
      imagePages: job.imagePages, maxTokens: job.maxTokens,
    });
    changed++;
  }
  return changed;
}
