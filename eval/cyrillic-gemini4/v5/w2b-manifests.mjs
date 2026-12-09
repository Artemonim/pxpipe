/** W2B journal identities for current pilot admission and read-only historical reporting. */
import { runW2b } from './w2b-runner.mjs';

export const RECORDED_TREE = '055b37b34789e872de41683002f6cf2368e8e6be';
const codeProtocol = '891dfa818a1a0a37c945a394090a32e299d183b9881153f6d8e37f1fc064f23b';
const textProtocol = 'ceee3789f8eed5be6b4fafa0bb357e54b2c9f90ee5237518e6db38713d343146';
export const RECORDED_JOURNALS = Object.freeze({
  'raw-w2b-text-pilot.jsonl': Object.freeze({ stage: 'pilot', wave: 'V5-W2.3', protocol_sha256: textProtocol,
    manifest_sha256: '0caa198fed31769a55b480a1f33399f3566def455b93fadcb49feba549a53596',
    cells_sha256: '5b44fb5274ffb94e46324c0a21d90815726bd49e9f73464a34c9732593b545c4' }),
  'raw-w2b-text-pilot-recheck.jsonl': Object.freeze({ stage: 'pilot-recheck', wave: 'V5-W2.3', protocol_sha256: textProtocol,
    manifest_sha256: '44f0dd7e9a4435a29b6d372fb7780e85fbfc26bbbe96852f82dabb49f283ca9b',
    cells_sha256: 'e683b7a0d37ac1cda960073d6533577f9e68230bdd524add5a48f77169cfee01' }),
  'raw-w2b-text-router.jsonl': Object.freeze({ stage: 'router', wave: 'V5-W2.3', protocol_sha256: textProtocol,
    manifest_sha256: '388fd1ca9c224c2280fb778e19930a00d73b67f776ae862ec6dd736b152788bb',
    cells_sha256: 'fc63eaf84b9561495a917f45a89c417f4e629c05eed24025037ff1fc43a91096' }),
  'raw-w2b-text-memory.jsonl': Object.freeze({ stage: 'memory', wave: 'V5-W2.3', protocol_sha256: textProtocol,
    manifest_sha256: '162dcebf969606df60e077b47f5a69145cb91cf0a6727ce72e86670cd8488ed8',
    cells_sha256: 'afcfb3f3efe2566271d57bd2a750b44e9e80cff75f4bc1074a3a95c2f7b997da' }),
  'raw-w2b-text-retrieval.jsonl': Object.freeze({ stage: 'retrieval', wave: 'V5-W2.3', protocol_sha256: textProtocol,
    manifest_sha256: 'c724513bff44f0bbf940271ab8fcb363f3d6ded35c549674e318fbe336d128bf',
    cells_sha256: 'cf8754a6a5e1ee44875e84483a0cc2c5a394fba033d4d29b065f18d293dd6d4f' }),
  'raw-w2b-text-delta.jsonl': Object.freeze({ stage: 'delta', wave: 'V5-W2.3', protocol_sha256: textProtocol,
    manifest_sha256: '3246b9e2eaa2444d4107b531a32be9d2f0321222c519a37f0107e0b43c30ec86',
    cells_sha256: 'a4950665b6c0152bd007d14cdbfc28dd8eff8f5e834b622d457524d71efeac6a' }),
  'raw-w2b-code-pilot.jsonl': Object.freeze({ stage: 'pilot', wave: 'V5-W2.4', protocol_sha256: codeProtocol,
    manifest_sha256: '7f3dee4f15f0db5ddf31f1585700f707d0f64b6bf7e77fcf26d860af6a091cea',
    cells_sha256: '0bad4fad20e47a42707ca02d100451401653b9a413d54aa505fe4197d61526a1' }),
  'raw-w2b-code-pilot-recheck.jsonl': Object.freeze({ stage: 'pilot-recheck', wave: 'V5-W2.4', protocol_sha256: codeProtocol,
    manifest_sha256: 'bc55101417ce96124c5d2f4357dc4836e1a8d9a4ccc68900a2cbebcb27eaa559',
    cells_sha256: '828826b056f421006ac72d9ba96bd622c5d81a8ee8d2703665de9c8a68433323' }),
});

// * The runner's own serialization binds each pilot receipt to its manifest and its two wire requests.
export async function registerPilotManifests(stages, build) {
  const entries = await Promise.all(stages.map(async (stage) => {
    const plan = await runW2b(build(stage), { mode: 'dry-run' });
    const requests = Object.freeze(Object.fromEntries(plan.cells.map((cell) => [cell.cell_id, cell.request_sha256])));
    return [stage, Object.freeze({ stage, wave: plan.wave, protocol_sha256: plan.protocol_sha256,
      manifest_sha256: plan.manifest_sha256, requests })];
  }));
  return Object.freeze(Object.fromEntries(entries));
}

export function matchesManifest(header, identity) {
  return Boolean(identity && header?.event === 'manifest' && header.stage === identity.stage && header.wave === identity.wave
    && header.protocol_sha256 === identity.protocol_sha256 && header.sha256 === identity.manifest_sha256);
}

export function matchesPilotRequests(rows, identity) {
  return Boolean(identity && Object.entries(identity.requests).every(([id, hash]) => {
    const result = rows.find((r) => r.event === 'result' && r.cell_id === id);
    return result?.request_sha256 === hash && rows.some((r) => r.event === 'attempt_started' && r.cell_id === id
      && r.attempt_id === result.attempt_id && r.request_sha256 === hash);
  }));
}
