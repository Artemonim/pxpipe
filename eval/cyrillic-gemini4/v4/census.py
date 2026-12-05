"""Offline numeric census. Reads explicit local archives, never initializes a consumer."""

import argparse
from collections import Counter
from dataclasses import replace
import json
import logging
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys

SNAPSHOT_BYTES = 178095552
FRESH = "fresh_full"
CONTINUE = "continuation_growing_transcript"
SHAPES = {FRESH, CONTINUE}
SHORT_KEYS = {"actions": "a", "action": "t", "silence_reason": "s", "text": "v",
              "reply_to_message_id": "r", "message_id": "m", "reaction_emoji": "e"}
STALE = "stale_chain_gap"
BUCKETS = (45_000, 60_000, 90_000)


def ratio(num, den):
    """Divide only when the population exists."""
    return num / den if den else None


def number(x):
    """Reject invalid or unobserved numeric measurements."""
    return type(x) in (int, float) and math.isfinite(x)


def unicode_counts(text):
    """Match the P0 historical pictograph range and bin the Cyrillic block separately."""
    chars = Counter(text)
    cyr = {ord(k): n for k, n in chars.items() if 0x0400 <= ord(k) <= 0x04ff}
    return Counter({"codepoints": len(text), "block_0400_04ff": sum(cyr.values()),
                    "russian_0410_044f_and_yo": sum(n for k, n in cyr.items()
                                                     if 0x0410 <= k <= 0x044f or k in (0x0401, 0x0451)),
                    "pictographs_1f000_1faff": sum(n for k, n in chars.items()
                                                   if 0x1f000 <= ord(k) <= 0x1faff)}), cyr


def count_images(rec, metrics, across):
    """Count identical canonical wire parts, including explicit coverage and avatar exclusions."""
    media = (rec.get("transport_fingerprints") or {}).get("ordered_media")
    expected = (rec.get("continuation") or {}).get("wire_input_image_count")
    if not isinstance(media, list) or not number(expected):
        return
    images = [m for m in media if m.get("content_type") in ("input_image", "image_url")]
    metrics["parts_with_original_file_key"] += sum(bool(m.get("file_unique_id")) for m in images)
    metrics["parts_with_original_bytes_digest"] += sum(bool(m.get("original_sha256")) for m in images)
    if len(images) != expected or any(not re.fullmatch(r"[0-9a-f]{64}", str(m.get("sha256"))) for m in images):
        return
    metrics["complete_wire_records"] += 1
    for group, items in [("all", images), ("without_active_avatar", [m for m in images if not m.get("is_active_avatar")])]:
        counts = Counter(m["sha256"] for m in items)
        duplicates = len(items) - len(counts)
        metrics[group + "_image_parts"] += len(items)
        metrics[group + "_repeated_within_prompt"] += duplicates
        metrics[group + "_prompts_with_repeat"] += int(duplicates > 0)
        across[group].update(counts.keys())


def planner_adapter(root):
    """Load the consumer's local planner functions without starting the consumer."""
    sys.dont_write_bytecode = True
    sys.path.insert(0, str((root / "src").resolve()))
    from not_artemonim_bot.llm import continuation_replay as replay

    def compare(projection, recorded, counts):
        decision = replay.parse_eligible_decision(projection)
        outcomes = []
        for threshold in (300, 1800):
            replay.reset_continuation_empirical_priors_for_tests()
            store = replay.ContinuationEmpiricalPriorStore()
            replay._seed_prior_for_decision(store, decision)
            typed = replay.build_planner_input(decision, prior_store=store)
            outcomes.append(replay.plan_router_continuation(replace(typed, max_gap_seconds=threshold)))
        old, new = outcomes
        counts["evaluated"] += 1
        counts["baseline_matches_recorded"] += int(old.selected_strategy == recorded)
        for threshold, chosen in zip((300, 1800), outcomes):
            counts[f"fresh_at_{threshold}s"] += int(chosen.selected_strategy == "fresh_canonical")
            counts[f"continuation_at_{threshold}s"] += int(chosen.selected_strategy == "cross_batch_continuation")
        if old.selected_strategy != new.selected_strategy:
            counts["strategy_changed"] += 1
            counts["changed_with_matching_baseline"] += int(old.selected_strategy == recorded)
            if old.selected_strategy == "fresh_canonical" and new.selected_strategy == "cross_batch_continuation":
                before, after = old.predicted_fresh_input_usd, new.predicted_continue_input_usd
                if number(before) and number(after):
                    counts["fresh_to_continuation_priced"] += 1
                    counts["predicted_input_saving_usd"] += before - after
                    if old.selected_strategy == recorded:
                        counts["baseline_matched_predicted_input_saving_usd"] += before - after
    return compare


def census(path, replay=None):
    """Compute aggregate-only historical populations and static one-step projections."""
    totals = Counter()
    photo = Counter()
    across = {"all": set(), "without_active_avatar": set()}
    seen = set()
    first_chars, all_chars, block, all_block = Counter(), Counter(), Counter(), Counter()
    guards = Counter()
    compact = Counter()
    usd = Counter(paired_cost_predictions_n=0, observed_full_cost_n=0)
    replay_counts = Counter()
    with path.open(encoding="utf-8-sig") as stream:
        for line in stream:
            if not line.strip():
                continue
            r = json.loads(line)
            totals["all_records"] += 1
            totals["all_source_message_id_present"] += int(bool(r.get("source_message_ids")))
            totals["all_prompt_strings_with_inline_image_data"] += int(isinstance(r.get("prompt_text"), str)
                                                                      and "data:image/" in r["prompt_text"])
            count_images(r, photo, across)
            cont = r.get("continuation") or {}
            shape = cont.get("request_shape")
            if r.get("llm_model") != "google/gemini-4-hydrogen" or r.get("call_stage") != "router_main" or shape not in SHAPES:
                continue
            totals[shape] += 1
            p = r.get("planner_input") or {}
            totals["planner_projection"] += int(bool(p))
            if replay is not None and p:
                replay(p, cont.get("selected_strategy"), replay_counts)
            actions = r.get("actions")
            if isinstance(actions, list) and all(isinstance(a, dict) for a in actions):
                totals["observed_actions"] += 1
                silence = sum(a.get("action") == "silence" for a in actions)
                totals["contains_silence"] += int(silence > 0)
                totals["sole_silence"] += int(silence == 1 and len(actions) == 1)
                keys = Counter(["actions"])
                for action in actions:
                    keys.update(action.keys())
                compact["eligible_responses"] += 1
                compact["top_and_direct_action_keys_replaced"] += sum(keys[k] for k in SHORT_KEYS)
                compact["ascii_bytes_saved"] += sum(keys[k] * (len(k) - len(v)) for k, v in SHORT_KEYS.items())
            prompt = r.get("prompt_text")
            if isinstance(prompt, str):
                counts, cyr = unicode_counts(prompt)
                all_chars.update(counts)
                all_block.update(cyr)
                if shape == FRESH and r.get("chat_id") is not None and r["chat_id"] not in seen:
                    seen.add(r["chat_id"])
                    first_chars.update(counts)
                    block.update(cyr)
            reasons = set(cont.get("reset_reasons") or [])
            gap = cont.get("same_chat_gap_ms")
            if shape != FRESH or STALE not in reasons:
                continue
            totals["fresh_with_stale_tag"] += 1
            if not number(gap) or not 300_000 < gap <= 1_800_000:
                continue
            totals["stale_in_window"] += 1
            if reasons != {STALE}:
                totals["competing_guard"] += 1
                # * Only emit predefined categories; unknown/private labels contribute to other.
                safe = {"prefix_changed", "hard_envelope_rejected", "missing_chain", "model_changed",
                        "append_catchup_failed", "chain_commit_rejected", "sticky_context_changed",
                        "stable_core_changed", "kb_changed", "avatar_changed", "memory_changed",
                        "append_coverage_incomplete", "semantic_revision_drift", "previous_state_unavailable",
                        "stateful_reanchor_required", "hard_envelope_violated", "media_digest_changed",
                        "tool_contract_changed", "model_route_changed", "chat_profile_changed"}
                for reason in reasons - {STALE}:
                    guards[reason if reason in safe else "other"] += 1
                continue
            totals["sole_stale"] += 1
            if not (p.get("continuation_enabled") and p.get("continuation_candidate") and p.get("last_chain")):
                continue
            totals["sole_with_candidate_chain"] += 1
            fresh = p.get("recorded_predicted_fresh_input_usd")
            alt = p.get("recorded_predicted_continue_input_usd")
            full_cost = cont.get("actual_cost_usd")
            if number(full_cost):
                usd["observed_full_cost_n"] += 1
                usd["observed_full_cost_usd"] += full_cost
            if number(fresh) and number(alt):
                usd["paired_cost_predictions_n"] += 1
                usd["predicted_fresh_input_usd"] += fresh
                usd["predicted_continue_input_usd"] += alt
                usd["one_step_signed_predicted_saving_usd"] += fresh - alt
                usd["positive_predicted_saving_only_usd"] += max(0, fresh - alt)
                usd["predicted_continue_cheaper_n"] += int(alt < fresh)
    population = totals[FRESH] + totals[CONTINUE]
    return {"counts": totals, "router_n": population, "wire_media_all_stages": {
                **photo, "unique_all": len(across["all"]) if photo["complete_wire_records"] else None,
                "unique_without_avatar": len(across["without_active_avatar"]) if photo["complete_wire_records"] else None,
                "excess_within_prompt_share": ratio(photo["all_repeated_within_prompt"], photo["all_image_parts"]),
                "archive_linked_pixel_pairs": None, "perceptual_duplicate_rate": None,
                "telegram_reencode_rate": None},
            "planner_one_step_replay": dict(replay_counts) if replay is not None else None,
            "static_projection": {"observed_fresh_share": ratio(totals[FRESH], population),
                "min_fresh_share_if_every_eligible_switches": ratio(totals[FRESH] - totals["sole_with_candidate_chain"], population),
                "max_fresh_share_if_none_switch": ratio(totals[FRESH], population),
                "competing_guards": guards, "cost": {**usd, "observed_full_cost_usd": usd.get("observed_full_cost_usd"),
                    "predicted_fresh_input_usd": usd.get("predicted_fresh_input_usd"),
                    "predicted_continue_input_usd": usd.get("predicted_continue_input_usd"),
                    "one_step_signed_predicted_saving_usd": usd.get("one_step_signed_predicted_saving_usd")}},
            "observed_actions": {"any_silence_share_of_router": ratio(totals["contains_silence"], population),
                "sole_silence_share_of_router": ratio(totals["sole_silence"], population),
                "short_keys": {**compact, "ascii_four_bytes_per_token_proxy_saved": compact["ascii_bytes_saved"] / 4}},
            "unicode": {"all_router_prompts": all_chars, "first_fresh_per_chat": first_chars,
                        "first_fresh_chats": len(seen), "first_fresh_cyrillic_histogram_by_codepoint": dict(sorted(block.items())),
                        "all_cyrillic_histogram_by_codepoint": dict(sorted(all_block.items()))}}


def histogram(sizes):
    """Use decimal kilobytes, pooling a session only once."""
    counts = [0] * (len(BUCKETS) + 1)
    for size in sizes:
        counts[sum(size >= edge for edge in BUCKETS)] += 1
    return {"sessions": len(sizes), "edges_bytes": BUCKETS, "counts": counts,
            "share_ge_45000": ratio(sum(counts[1:]), len(sizes))}


def sealed_histogram(path):
    """Aggregate a read-only session export of disjoint logical UTF-8 intervals."""
    sessions = {}
    with path.open(encoding="utf-8-sig") as stream:
        for line in stream:
            if not line.strip():
                continue
            row = json.loads(line)
            session = row["session_key"]
            if not isinstance(session, str) or not session or session in sessions:
                raise ValueError("invalid session export")
            segments = row["segments"]
            if not isinstance(segments, list):
                raise ValueError("invalid segment list")
            intervals = {}
            for segment in segments:
                if segment["kind"] not in {"sealed_history", "ci"}:
                    raise ValueError("invalid kind")
                origin = segment.get("origin_key")
                if not isinstance(origin, str) or not origin:
                    raise ValueError("invalid origin key")
                start, stop = segment["start_utf8_byte"], segment["end_utf8_byte"]
                if type(start) is not int or type(stop) is not int or not 0 <= start <= stop:
                    raise ValueError("invalid interval")
                intervals.setdefault(origin, []).append((start, stop))
            n = 0
            for spans in intervals.values():
                end = 0
                for start, stop in sorted(spans):
                    n += max(0, stop - max(start, end))
                    end = max(end, stop)
            sessions[session] = n
    return histogram(list(sessions.values()))


def native_census(root):
    """Read logical text byte lengths from the explicit root's closed SQLite snapshot."""
    out = {"explicit_database_present": None, "logical_history": None, "sealed_and_ci": None}
    if root is None:
        return out
    root = root.resolve()
    path = (root / "data" / "state.db").resolve()
    if not path.is_relative_to(root):
        raise ValueError("snapshot outside selected root")
    try:
        mode = path.stat().st_mode
    except FileNotFoundError:
        out["explicit_database_present"] = 0
        return out
    if not stat.S_ISREG(mode):
        raise ValueError("invalid snapshot file")
    out["explicit_database_present"] = 1
    for suffix in ("-wal", "-journal"):
        try:
            Path(str(path) + suffix).lstat()
        except FileNotFoundError:
            continue
        out["needs_consistent_snapshot"] = 1
        return out
    with sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        sizes = [v for (v,) in db.execute("""
            SELECT COALESCE(SUM(length(CAST(l.text AS BLOB))), 0)
            FROM sessions AS s LEFT JOIN log_entries AS l ON l.session_id = s.session_id
            GROUP BY s.session_id
        """)]
    out["logical_history"] = histogram(sizes)
    return out


def originals_inventory(folder):
    """Inventory only the names in the documented flat originals directory."""
    if not folder.is_dir():
        return None
    bins, sidecars = set(), set()
    with os.scandir(folder) as entries:
        for entry in entries:
            if not entry.is_file(follow_symlinks=False):
                continue
            stem, ext = os.path.splitext(entry.name)
            if ext in (".bin", ".json") and re.fullmatch(r"[0-9a-f]{64}", stem):
                (bins if ext == ".bin" else sidecars).add(stem)
    return {"binary_entries": len(bins), "sidecars": len(sidecars), "paired": len(bins & sidecars)}


class CensusArguments(argparse.ArgumentParser):
    """Avoid reflecting private paths in argument errors."""

    def error(self, message):
        self.exit(2, "Invalid census arguments. Use --help.\n")


def main():
    """Locate only designated input trees or consume explicit paths."""
    parser = CensusArguments(description=__doc__)
    parser.add_argument("--router-root", type=Path, help="Consumer repository root containing the designated historical log inventory")
    parser.add_argument("--router-log", type=Path, help="Explicit local router JSONL snapshot")
    parser.add_argument("--replay-planner", action="store_true", help="Use audited consumer code from --router-root for a paired local one-step replay")
    parser.add_argument("--techlead-root", type=Path, help="Consumer installation or backup root with data/state.db")
    parser.add_argument("--sealed-archive", type=Path, help="Authorized UTF-8 segment inventory. See W0_METHODS.md")
    args = parser.parse_args()
    candidates = []
    if args.router_log:
        candidates = [args.router_log]
    elif args.router_root:
        folder = args.router_root / ".ci_cache" / "logs" / "sessions"
        candidates = [p for p in folder.glob("*/llm-responses.jsonl") if p.is_file() and p.stat().st_size == SNAPSHOT_BYTES]
    result = {"router_log_candidates": len(candidates), "router": None,
              "techlead": native_census(args.techlead_root)}
    result["originals_inventory"] = originals_inventory(args.router_root / "data" / "raw_archive" / "originals") if args.router_root else None
    if args.replay_planner and not args.router_root:
        parser.error("missing source root")
    if len(candidates) == 1 and candidates[0].is_file():
        logging.disable(logging.CRITICAL)
        result["router"] = census(candidates[0], planner_adapter(args.router_root) if args.replay_planner else None)
    if args.sealed_archive:
        result["techlead"]["sealed_and_ci"] = sealed_histogram(args.sealed_archive)
    print(json.dumps(result, ensure_ascii=True, indent=2, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # * A consumer import or validation failure may contain private data in its exception text.
        sys.exit("Local census input is unavailable or inconsistent; no aggregates released.")
