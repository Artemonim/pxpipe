# P0 Offline Audit Report (`$0.00` API spend)

**Generated:** 2026-12-05T13:24:04.639Z · **v2 reconciliation USD diff:** `$0`

## Z1. `RuFactsheetV2` 13-Price Cliff vs `RuFactsheetV3` Fix
- S2-v3 baseline: v2 rubles=`9`, v3 rubles=`9` (`618` chars)
- Cliff test (>12 prices): **v2 wiped all rubles = `true`** (count=`0`), **v3 kept `23` rubles** (1 620 ₽: `true`, 2 390 ₽: `true`)
- 100 KB reordered end-section test (`99638` B): v2 wiped=`true`, v3 kept=`40` (contains end-section 1 777 ₽: `true`)

## Z2. Deep Re-Analysis of `raw-v2.jsonl`
### Z2.1 `G3R` (8×14) vs `G3T` (6×14) Paired Reasoning & Total Cost
| Suite | Arm | N | G3T Exact | G3R Exact | McNemar p | G3T Reas | G3R Reas | ΔReas (R−T) 95% CI | G3T USD | G3R USD | R cheaper? |
|---|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---|
| 1A | Image | 40 | 92.5% | 95% | 1 | 276.6 | 256.88 | [-47.650625, 7.075625] | $0.140911 | $0.167126 | false |
| 1A | Image+RuFactsheetV2 | 40 | 97.5% | 100% | 1 | 236.93 | 224.35 | [-40.900625, 13.300625] | $0.196714 | $0.22554 | false |
| 1B | Image | 30 | 93.33% | 96.67% | 1 | 221.23 | 208.43 | [-35.868333, 7.701667] | $0.052657 | $0.051225 | true |
| 1C | Image | 46 | 95.65% | 95.65% | 1 | 205.5 | 225.07 | [-18.392935, 65.73913] | $0.076579 | $0.079954 | false |
| S2-v3 | Image-G3T_vs_Image-G3R | 30 | 90% | 93.33% | 1 | 208.03 | 207.1 | [-19.24, 17.768333] | $0.100008 | $0.098079 | true |
| 2B-v2 | Image-dense | 25 | 84% | 100% | 0.125 | 1396.84 | 1384.76 | [-131.353, 106.584] | $0.220568 | $0.239682 | false |
| 2B-v2 | Image-dense+FS | 25 | 100% | 100% | 1 | 1173.56 | 1203.04 | [-46.681, 107.258] | $0.200242 | $0.224983 | false |

### Z2.2 `api_ms` OLS Decomposition
- **hydrogen_all** (N=1227): `R² = 0.5992`, RMSE=`1140.61 ms`, coeffs=`{"intercept":1813.8722,"reasoning_tokens":3.129059,"visible_output_tokens":0.142466,"image_count":-219.305293,"image_bytes_kb":6.88893,"prompt_tokens_k":10.542216,"cached_tokens_k":24.79523}`, std_betas=`{"reasoning_tokens":0.5725,"visible_output_tokens":0.0016,"image_count":-0.2377,"image_bytes_kb":0.6147,"prompt_tokens_k":0.0335,"cached_tokens_k":0.0654}`
- **hydrogen_images_only** (N=703): `R² = 0.7487`, RMSE=`908.09 ms`, coeffs=`{"intercept":1939.0828,"reasoning_tokens":2.593024,"visible_output_tokens":14.525143,"image_count":-262.091426,"image_bytes_kb":7.024566,"cached_tokens_k":-10.743089}`, std_betas=`{"reasoning_tokens":0.5666,"visible_output_tokens":0.1571,"image_count":-0.2189,"image_bytes_kb":0.5521,"cached_tokens_k":-0.0045}`
- **neon_all** (N=22): `R² = 0.9935`, RMSE=`1252.63 ms`, coeffs=`{"intercept":4252.9865,"reasoning_tokens":6.573952,"image_count":-101.713101,"prompt_tokens_k":-48.941288}`, std_betas=`{"reasoning_tokens":0.9932,"image_count":-0.0112,"prompt_tokens_k":-0.0237}`

### Z2.3 S1 `target` Recipient Audit
- **Text-cold**: valid_json=`30/30`, rule+sanction=`9/9`, target_ok=`1/9`, **rule+sanction ok but wrong target = `8`**
- **Text-C2**: valid_json=`30/30`, rule+sanction=`9/9`, target_ok=`1/9`, **rule+sanction ok but wrong target = `8`**
- **Image-prod-pointer**: valid_json=`27/30`, rule+sanction=`8/9`, target_ok=`1/9`, **rule+sanction ok but wrong target = `7`**

### Z2.5–Z2.6 Error Coordinates, Line-Wrap Splits & `$0` Source-Substring Detector
- Total image wrong answers analyzed: `32`
- **Catchable at `$0` via verbatim source check:** `19 / 32`
- Wrapped across line break: `3` · Crosses 256px seam: `8` · Crosses 768px seam: `4`

### Z2.7 Max-Cell Rule for Paid Page Count
| Corpus | Chars | G3T pages | G3R pages | G4T pages | Max cell at G3T page count |
|---|---:|---:|---:|---:|---|
| 1A-v2 | 31440 | 3 | 4 | 4 | **G3T** |
| 1B-v2 | 2359 | 1 | 1 | 1 | **G4T** |
| 1C-v1 | 1533 | 1 | 1 | 1 | **G4T** |
| S1-policy | 38376 | 3 | 4 | 5 | **G3T** |
| S2-v3 | 27407 | 3 | 3 | 4 | **G3R** |
| 2B-v2-item1 | 39662 | 4 | 5 | 5 | **G3T** |
| CACHE-v2 | 57000 | 5 | 6 | 7 | **G3T** |

### Z2.8 `Neon xhigh` Economic Ceiling (from v2 Text Baselines)
- **1A** (N=4): prompt=15201, reasoning=1094, output share=`26.64%`, **max savings at 0 input = `73.36%`**, **at 4× input & Δreas=0 = `55.02%`**
- **1B** (N=4): prompt=905.5, reasoning=1951.5, output share=`91.55%`, **max savings at 0 input = `8.45%`**, **at 4× input & Δreas=0 = `6.34%`**
- **2B-v2** (N=3): prompt=18925.7, reasoning=1901.7, output share=`34.12%`, **max savings at 0 input = `65.88%`**, **at 4× input & Δreas=0 = `49.41%`**

## Z3. Pixel Homoglyphs, Unicode Coverage & Determinism
- **G3T** (8x13): **18/18 Latin/Cyrillic homoglyph pairs are 100% byte-identical** (A/А, B/В, C/С, E/Е, H/Н, K/К, M/М, O/О, P/Р, T/Т, X/Х, a/а, c/с, e/е, o/о, p/р, x/х, y/у)
- **G3R** (8x14): **18/18 Latin/Cyrillic homoglyph pairs are 100% byte-identical** (A/А, B/В, C/С, E/Е, H/Н, K/К, M/М, O/О, P/Р, T/Т, X/Х, a/а, c/с, e/е, o/о, p/р, x/х, y/у)
- **G4T** (9x15): **18/18 Latin/Cyrillic homoglyph pairs are 100% byte-identical** (A/А, B/В, C/С, E/Е, H/Н, K/К, M/М, O/О, P/Р, T/Т, X/Х, a/а, c/с, e/е, o/о, p/р, x/х, y/у)
- Literal `¶` throws `sentinel_collision`: `true`; neutralized round-trip safe: `true`; NFD combining `U+0308` in atlas: `false`
- Byte determinism (5× renders): G3T PNG=`true`, VP8L=`true`; G3R PNG=`true`, VP8L=`true`

## Z4. Production Census (Privacy-Safe Aggregates) & `isCompressionProfitable` Calibration
- Production log analyzed: `true`
- Hydrogen router calls: `196` fresh_full, `318` continuation across `44` unique chats; pin_modes=`{"system_explicit":196,"continuation_unpinned":318}`
- **Existing wire images in prod:** mean=`9.56`, p50=`6`, p95=`26`, max=`42`; **estimated vision token share of prompt = `12.11%` mean (p50 `8.89%`, p95 `28.72%`)**
- Fresh miss root causes: `first_changed_prefix_section={"system":45,"null":150,"memory":1}`, `chain_destroy={"null":196}`, `reset_reasons={"chain_state_unavailable":45,"previous_state_unavailable":5,"continuation_candidate_unavailable":30,"append_coverage_incomplete":22,"stale_chain_gap":132,"sticky_context_changed":1,"history_edit_or_delete":3,"client_support_day_boundary":1,"missing_chain":1}`
- Same-chat consecutive fresh divergence offset: p10=`182599`, p50=`185509`, p90=`200883` chars (median relative pos=`0.954`)
- Cross-chat common prefix: p50=`70879` chars, p90=`70880` chars
- Codepoints outside dense atlas: `4381` (5.146 per 10k chars), blocks=`{"Emoji_Pictographs":1171,"Other_Unicode":2765,"Misc_Symbols_Dingbats":136,"General_Punctuation":292,"Latin1_Supplement":16,"Letterlike_Symbols":1}`
- ID Hamming-1 near-collisions: mean=`5.95`/prompt, max=`52`
- Real prod fresh_full gate pass counts (`N=196`): stock_cold=`196`, stock_amort5=`196`, cyr_g3t_cold=`196`, cyr_g3r_cold=`196`, cyr_g3t_amort5=`0`; p50 G4 warm Δreas budget=`528.1` tok, cold=`10561.5` tok

### `isCompressionProfitable` Gate Calibration (Reflowed RU `2.86` chars/tok, `G3T` 13 209 chars/pg, `1 080` vtok/pg)
| Chars | Est RU text tok | G3T pages | Stock cold | RU G3T cold | RU G3T G4-amort(N=5 Dec/Jan) | G4 Warm Δreas budget | G4 Cold Δreas budget |
|---:|---:|---:|---|---|---|---:|---:|
| 5000 | 1748 | 1 | true | true | false/false | 7 tok | 134 tok |
| 15000 | 5245 | 2 | true | true | false/false | 31 tok | 617 tok |
| 30000 | 10490 | 3 | true | true | false/false | 72 tok | 1450 tok |
| 50000 | 17483 | 4 | true | true | false/false | 132 tok | 2633 tok |
| 70000 | 24476 | 6 | true | true | false/false | 180 tok | 3599 tok |
| 100000 | 34965 | 8 | true | true | false/false | 263 tok | 5265 tok |
| 150000 | 52448 | 12 | true | true | false/false | 395 tok | 7898 tok |
| 200000 | 69930 | 16 | true | true | false/false | 527 tok | 10530 tok |

