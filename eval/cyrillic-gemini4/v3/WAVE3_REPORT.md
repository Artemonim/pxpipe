# Wave 3 Report — `TechleadBot` on `Neon high`/`xhigh` (P4), Ops/Multi-Turn (P6) & ColdMemory Holdout Pilot (P7)

**Generated:** 2026-12-05T15:53:01.655Z · **Logical Jobs:** 227/238 completed (11 tech errors) · **Wave 3 Spend:** `$2.927026` (P4=`$2.43406665`, P6=`$0.256081275`, P7=`$0.2368785`)

## 1. Summary by Suite & Arm (Intent-to-Treat)
| Suite | Arm | Model / Reasoning / Tier(obs) | Done/ITT | Exact ITT (Comp) | PatchApp | Confab / FalsePrem | Pages | Prompt | Hits | Reas | API/Tot p95 ms | USD ($/solved) |
|---|---|---|---:|---|---|---|---:|---:|---:|---:|---|---:|
| 2B-v2-Neon-high | Image-CodeSpleen-SharpMeta | gemini-4-neon effort=high flex(flex) | 7/8 | **87.5%** (100%) | — | — / — | 2 | 3058.3 | 0 | 1880.9 | 21271.2 / 21323.1 | $0.169347 ($0.024192) |
| 2B-v2-Neon-high | Image-G3T-hollow0+FSv3+PageIdx | gemini-4-neon effort=high flex(flex) | 8/8 | **100%** (100%) | — | — / — | 4 | 4783.1 | 0 | 1722.4 | 17620.9 / 17671.1 | $0.164385 ($0.020548) |
| 2B-v2-Neon-high | Image-LangAware+FSv3+Cap1536 | gemini-4-neon max_tokens=1536 flex(flex) | 7/8 | **75%** (85.71%) | — | — / — | 3 | 3695.7 | 0 | 2668.9 | 27316 / 27365.8 | $0.218372 ($0.036395) |
| 2B-v2-Neon-high | Image-LangAware+FSv3+PageIdx | gemini-4-neon effort=high flex(flex) | 6/8 | **62.5%** (83.33%) | — | — / — | 3 | 3694.5 | 0 | 2648 | 30829.1 / 30874.8 | $0.227687 ($0.045537) |
| 2B-v2-Neon-high | Text-excerpt | gemini-4-neon effort=high flex(flex) | 8/8 | **100%** (100%) | — | — / — | 0 | 1419.8 | 0 | 682.6 | 9507.6 / 9553.3 | $0.06164 ($0.007705) |
| 2B-v2-Neon-high | Text-full | gemini-4-neon effort=high flex(flex) | 8/8 | **100%** (100%) | — | — / — | 0 | 18793.8 | 1 | 685.3 | 9452.1 / 9499.2 | $0.245487 ($0.030686) |
| 2B-v2-Neon-xhigh | Image-CodeSpleen-SharpMeta | gemini-4-neon effort=xhigh flex(flex) | 4/4 | **100%** (100%) | — | — / — | 2 | 3057.8 | 0 | 5628.5 | 54265.3 / 54315 | $0.188956 ($0.047239) |
| 2B-v2-Neon-xhigh | Image-LangAware+FSv3+PageIdx | gemini-4-neon effort=xhigh flex(flex) | 3/4 | **75%** (100%) | — | — / — | 3 | 3697 | 0 | 6981.3 | 51625.2 / 51677.3 | $0.242016 ($0.080672) |
| 2B-v2-Neon-xhigh | Text-full | gemini-4-neon effort=xhigh flex(flex) | 4/4 | **100%** (100%) | — | — / — | 0 | 18524 | 0 | 1848 | 17980.5 / 18023.1 | $0.168339 ($0.042085) |
| P4B-NoLiMa-Neon-high | Image-LangAware-detailHigh | gemini-4-neon effort=high flex(flex) | 5/6 | **83.33%** (100%) | — | — / — | 1 | 1408.6 | 0 | 1763 | 26353.1 / 26401.7 | $0.110247 ($0.022049) |
| P4B-NoLiMa-Neon-high | Image-LangAware-detailLow | gemini-4-neon effort=high flex(flex) | 2/6 | **33.33%** (100%) | — | — / — | 1 | 596 | 0 | 2739.5 | 31869.9 / 31908.5 | $0.169487 ($0.084743) |
| P4B-NoLiMa-Neon-high | Text-full | gemini-4-neon effort=high flex(flex) | 6/6 | **100%** (100%) | — | — / — | 0 | 6464.8 | 0 | 758.5 | 19702.7 / 19746.7 | $0.093276 ($0.015546) |
| P4B-NoLiMa-Neon-high | Text-grep-symptom | gemini-4-neon effort=high flex(flex) | 6/6 | **83.33%** (83.33%) | — | — / — | 0 | 794.7 | 0 | 1542.7 | 33775.3 / 33827.9 | $0.078665 ($0.015733) |
| P4C-E2E-Patch-Pilot-Neon-high | Image-LangAware-Spleen | gemini-4-neon effort=high flex(flex) | 5/6 | **83.33%** (100%) | 5/6 | — / — | 2 | 2317 | 0 | 2059.6 | 29441.2 / 29537.4 | $0.130332 ($0.026066) |
| P4C-E2E-Patch-Pilot-Neon-high | Image-Selective-HistoryCiPNG | gemini-4-neon effort=high flex(flex) | 6/6 | **83.33%** (83.33%) | 5/6 | — / — | 1 | 5126.3 | 0 | 619.2 | 12352.5 / 12426.8 | $0.07637 ($0.015274) |
| P4C-E2E-Patch-Pilot-Neon-high | Text-full | gemini-4-neon effort=high flex(flex) | 6/6 | **83.33%** (83.33%) | 5/6 | — / — | 0 | 6656.2 | 0 | 603.3 | 14120.7 / 14207.4 | $0.089463 ($0.017893) |
| P6A-Flex-vs-Standard-Pilot | Image-G3T-hollow0-flex | gemini-4-hydrogen effort=low flex(flex) | 8/8 | **100%** (100%) | — | — / — | 5 | 6309.5 | 5 | 145.1 | 4447.1 / 4497.8 | $0.027418 ($0.003427) |
| P6A-Flex-vs-Standard-Pilot | Image-G3T-hollow0-standard | gemini-4-hydrogen effort=low standard(default) | 8/8 | **100%** (100%) | — | — / — | 5 | 6309.5 | 8 | 143.3 | 4816 / 4874.5 | $inc ($—) |
| P6B-CacheControl-Off | Default-implicit | gemini-4-hydrogen effort=low flex(flex) | 2/2 | **100%** (100%) | — | — / — | 0 | 19663.5 | 1 | 98.5 | 1589.7 / 1652.6 | $0.018624 ($0.009312) |
| P6B-CacheControl-Off | Google-cacheControl-off | gemini-4-hydrogen effort=low flex(flex) | 1/1 | **100%** (100%) | — | — / — | 0 | 19661 | 1 | 80 | 2507.8 / 2548.5 | $0.003436 ($0.003436) |
| P6B-CacheControl-Off | Snake-cache_control-off | gemini-4-hydrogen effort=low flex(flex) | 1/1 | **100%** (100%) | — | — / — | 0 | 19666 | 1 | 87 | 1798.7 / 1843.5 | $0.002565 ($0.002565) |
| P6C-MultiTurn-Replay-Hydrogen | Image-G3T-hollow0-multiturn | gemini-4-hydrogen effort=low flex(flex) | 8/8 | **100%** (100%) | — | — / — | 5 | 6329.9 | 6 | 78.8 | 4689.4 / 4990.8 | $0.022745 ($0.002843) |
| P6C-MultiTurn-Replay-Hydrogen | Text-C2-multiturn | gemini-4-hydrogen effort=low flex(flex) | 8/8 | **100%** (100%) | — | — / — | 0 | 19842.6 | 7 | 41.8 | 2418 / 2636.7 | $0.032039 ($0.004005) |
| P6C-MultiTurn-Replay-Neon | Image-CodeSpleen-multiturn | gemini-4-neon effort=high flex(flex) | 4/4 | **100%** (100%) | — | — / — | 2 | 3092.5 | 3 | 410.8 | 9029 / 9074.2 | $0.026984 ($0.006746) |
| P6C-MultiTurn-Replay-Neon | Text-C2-multiturn | gemini-4-neon effort=high flex(flex) | 4/4 | **100%** (100%) | — | — / — | 0 | 17334.5 | 3 | 186.8 | 11823.9 / 11863.9 | $0.044831 ($0.011208) |
| P7-ColdMemory-Holdout-Pilot | Image-G3R-VP8L+FSv3 | gemini-4-hydrogen effort=low flex(flex) | 30/30 | **100%** (100%) | — | 0/15 eval (err=0, safeRef=0) / 15/15 | 2 | 2422.4 | 0 | 147 | 3229 / 3283.8 | $0.071885 ($0.002396) |
| P7-ColdMemory-Holdout-Pilot | Image-G4T-detailLow+FSv3 | gemini-4-hydrogen effort=low flex(flex) | 30/30 | **100%** (100%) | — | 0/15 eval (err=0, safeRef=0) / 15/15 | 2 | 794.4 | 0 | 143 | 2873.7 / 2919.8 | $0.034802 ($0.00116) |
| P7-ColdMemory-Holdout-Pilot | Text-cold | gemini-4-hydrogen effort=low flex(flex) | 30/30 | **100%** (100%) | — | 0/15 eval (err=0, safeRef=0) / 15/15 | 0 | 5360.6 | 0 | 77.6 | 2227.5 / 2279.5 | $0.130192 ($0.00434) |

## 2. Paired Comparisons (All Text Baselines, All-Attempt Cost, End-to-End Δp95)
| Suite | Arm vs Baseline | N | Net Savings % | ΔTotal p95 ms | ΔAPI mean ms (95% CI) | ΔReas mean (95% CI) | McNemar p |
|---|---|---:|---:|---:|---|---|---:|
| 2B-v2-Neon-high | Image-CodeSpleen-SharpMeta vs Text-full | 8 | **n/a%** | 17921.2 | 10412 [7286, 14586] | 1472.5 [1012.7, 2144.6] | 1 |
| 2B-v2-Neon-high | Image-G3T-hollow0+FSv3+PageIdx vs Text-full | 8 | **33.04%** | 8172 | 7996 [7094, 8937] | 1037.1 [930.6, 1142.1] | 1 |
| 2B-v2-Neon-high | Image-LangAware+FSv3+Cap1536 vs Text-full | 8 | **n/a%** | 21421.3 | 15923 [13142, 18710] | 2162 [1686.5, 2671.6] | 0.5 |
| 2B-v2-Neon-high | Image-LangAware+FSv3+PageIdx vs Text-full | 8 | **n/a%** | 26680.6 | 18090 [13413, 22729] | 2324.8 [1763, 2885.6] | 0.25 |
| 2B-v2-Neon-high | Image-CodeSpleen-SharpMeta vs Text-excerpt | 8 | **n/a%** | 17867.1 | 11363 [8330, 15466] | 1475.1 [1015, 2122.7] | 1 |
| 2B-v2-Neon-high | Image-G3T-hollow0+FSv3+PageIdx vs Text-excerpt | 8 | **-166.69%** | 8117.9 | 8946 [7696, 10209] | 1039.8 [945.4, 1143.5] | 1 |
| 2B-v2-Neon-high | Image-LangAware+FSv3+Cap1536 vs Text-excerpt | 8 | **n/a%** | 21367.2 | 16874 [13901, 19800] | 2164.6 [1746.4, 2626.9] | 0.5 |
| 2B-v2-Neon-high | Image-LangAware+FSv3+PageIdx vs Text-excerpt | 8 | **n/a%** | 26626.5 | 19040 [13900, 23753] | 2327.4 [1779.6, 2875.3] | 0.25 |
| 2B-v2-Neon-xhigh | Image-CodeSpleen-SharpMeta vs Text-full | 4 | **-12.25%** | 36291.9 | 27980 [23330, 36508] | 3780.5 [3364.5, 4424.8] | 1 |
| 2B-v2-Neon-xhigh | Image-LangAware+FSv3+PageIdx vs Text-full | 4 | **n/a%** | 37898.6 | 36373 [33314, 38402] | 5436 [5007.8, 5742.5] | 1 |
| P4B-NoLiMa-Neon-high | Image-LangAware-detailHigh vs Text-full | 6 | **n/a%** | 13704.5 | 11784 [6797, 16596] | 1393.3 [994.8, 1734.5] | 1 |
| P4B-NoLiMa-Neon-high | Image-LangAware-detailLow vs Text-full | 6 | **n/a%** | 14646.6 | 20115 [13367, 26516] | 2885.3 [2066.2, 3631.4] | 0.125 |
| P4B-NoLiMa-Neon-high | Image-LangAware-detailHigh vs Text-grep-symptom | 6 | **n/a%** | -376.7 | 6131 [-3678, 14657] | 609.2 [-567.5, 1551.5] | 1 |
| P4B-NoLiMa-Neon-high | Image-LangAware-detailLow vs Text-grep-symptom | 6 | **n/a%** | 565.3 | 14461 [5310, 22911] | 2101.2 [927.8, 3270.2] | 0.25 |
| P4C-E2E-Patch-Pilot-Neon-high | Image-LangAware-Spleen vs Text-full | 6 | **n/a%** | 19599.4 | 14420 [11107, 18295] | 1795.7 [1495.7, 2126.5] | 1 |
| P4C-E2E-Patch-Pilot-Neon-high | Image-Selective-HistoryCiPNG vs Text-full | 6 | **14.64%** | -1780.6 | 986 [-416, 2251] | 15.8 [-177.3, 128] | 1 |
| P6A-Flex-vs-Standard-Pilot | Image-G3T-hollow0-standard vs Image-G3T-hollow0-flex | 8 | **n/a%** | 376.7 | 91 [-215, 392] | -1.9 [-44.7, 37.6] | 1 |
| P6C-MultiTurn-Replay-Hydrogen | Image-G3T-hollow0-multiturn vs Text-C2-multiturn | 8 | **29.01%** | 2354.1 | 1737 [1285, 2243] | 37 [-5, 80.1] | 1 |
| P6C-MultiTurn-Replay-Neon | Image-CodeSpleen-multiturn vs Text-C2-multiturn | 4 | **39.81%** | -2789.8 | 802 [-2281, 3368] | 224 [-104, 552] | 1 |
| P7-ColdMemory-Holdout-Pilot | Image-G3R-VP8L+FSv3 vs Text-cold | 30 | **44.79%** | 1004.3 | 925 [665, 1184] | 69.4 [55.8, 83] | 1 |
| P7-ColdMemory-Holdout-Pilot | Image-G4T-detailLow+FSv3 vs Text-cold | 30 | **73.27%** | 640.3 | 520 [326, 693] | 65.3 [54.1, 76.7] | 1 |

## 3. P6-B Live `cacheControl` / `cache_control` Off Probe
| Step | Arm | Status | HTTP | Outcome | Prompt | Cached | CacheWrite | Error |
|---|---|---|---:|---|---:|---:|---:|---|
| 01-default-cold | Default-implicit | success | 200 | **control** | 19665 | **0** | 0 | — |
| 02-default-warm-control | Default-implicit | success | 200 | **control** | 19662 | **16384** | 0 | — |
| 03-google-cacheControl-off | Google-cacheControl-off | success | 200 | **ignored_still_cached** | 19661 | **16384** | 0 | — |
| 04-snake-cache_control-off | Snake-cache_control-off | success | 200 | **ignored_still_cached** | 19666 | **17612** | 0 | — |

## 4. P6-C Multi-Turn Fixed-Transcript Replay Curves
### P6C-MultiTurn-Replay-Hydrogen
- **Image-G3T-hollow0-multiturn**: T1(cached=0, reas=91, cum=$0.004861, ok=true) → T2(cached=3942, reas=39, cum=$0.006759, ok=true) → T3(cached=0, reas=143, cum=$0.01244, ok=true) → T4(cached=4024, reas=30, cum=$0.014318, ok=true) → T5(cached=4078, reas=102, cum=$0.016475, ok=true) → T6(cached=4725, reas=47, cum=$0.018494, ok=true) → T7(cached=4170, reas=71, cum=$0.020567, ok=true) → T8(cached=4227, reas=107, cum=$0.022745, ok=true)
- **Text-C2-multiturn**: T1(cached=0, reas=35, cum=$0.014917, ok=true) → T2(cached=17630, reas=80, cum=$0.017482, ok=true) → T3(cached=17670, reas=0, cum=$0.019777, ok=true) → T4(cached=17712, reas=58, cum=$0.022273, ok=true) → T5(cached=17766, reas=42, cum=$0.024723, ok=true) → T6(cached=17810, reas=33, cum=$0.027106, ok=true) → T7(cached=17858, reas=86, cum=$0.029749, ok=true) → T8(cached=17915, reas=0, cum=$0.032039, ok=true)

### P6C-MultiTurn-Replay-Neon
- **Image-CodeSpleen-multiturn**: T1(cached=0, reas=621, cum=$0.009242, ok=true) → T2(cached=977, reas=654, cum=$0.017383, ok=true) → T3(cached=1017, reas=119, cum=$0.021721, ok=true) → T4(cached=1049, reas=249, cum=$0.026984, ok=true)
- **Text-C2-multiturn**: T1(cached=0, reas=83, cum=$0.02657, ok=true) → T2(cached=15219, reas=88, cum=$0.031534, ok=true) → T3(cached=15259, reas=66, cum=$0.036543, ok=true) → T4(cached=15291, reas=510, cum=$0.044831, ok=true)

