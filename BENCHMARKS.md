# Wintether benchmarks

> **Note:** These measurements come from one local Windows x64 machine running Wintether `1.0.0` with Node.js `v26.15.0`. They do **not** compare Wintether's speed against third-party tools. The embedded `BENCHMARKS.md` inside the signed `1.0.0` bundle predates this GitHub cleanup.

## Reproducible `1.0.0` measurements (2026-12-22)

Keep two kinds of timing separate:

- **Warm discovery latency** measures MCP `tools/list` round trips over local stdio (routing overhead only — not browser or desktop work).
- **Task duration** measures end-to-end work including browser rendering, UI Automation, and verification.

### 1. Five-minute budget run

Command (with pinned Node.js `v26.15.0` against the `1.0.0` engine):

```powershell
node scripts/perf-budget.mjs --minutes 5
```

| Metric | Result | Budget | Units / scope |
| --- | ---: | ---: | --- |
| Initial tool definitions (`o200k_base`) | **955** | `< 2,000` | Tokens loaded at MCP startup |
| Warm discovery latency (p95) | **0.95 ms** | `< 10 ms` | Local MCP `tools/list` round trip |
| Idle MCP host working set | **98.6 MB** | `< 150 MB` | Host process memory |
| Idle native engine working set | **25.4 MB** | Recorded | Engine process memory |
| Combined idle CPU (301.0 s window) | **0.017%** | `< 1%` | Host + engine averaged over 5 min |
| Engine crash recovery | **1,539 ms** | `< 10,000 ms` | Killed engine → live engine + successful MCP call (within `2,000 ms` engineering target) |
| Emergency-stop acknowledgement | **505 ms** | `< 1,000 ms` | Stop flag → session teardown |

### 2. Paired workload benchmark suite

Command:

```powershell
node scripts/benchmark-suite.mjs
```

| Metric | Result | Meaning |
| --- | ---: | --- |
| Total fixture attempts | **376/376** | All timed attempts passed in this workload |
| Browser-to-desktop transfers | **5/5** | Cross-app table transfers from Chromium to Notepad verified |
| Initial tool definitions (`o200k_base`) | **955 tokens** | `88.6%` workflow token reduction vs native engine baseline |
| Warm discovery latency (p95) | **0.82 ms** | Local MCP `tools/list` round trip |
| MCP host working set | **84,308 K** | Measured during the suite |

### Repeat single-purpose scripts

- `node scripts/benchmark.mjs` — startup schema token count, warm discovery latency, and host memory.
- `node scripts/benchmark-workflow.mjs` — paired browser fixture token comparison against the native engine baseline.
- `npm run benchmark` — runs `scripts/benchmark-suite.mjs`.
- `npm run perf:budget` — runs a short budget sample (append `-- --minutes 5` for the full 5-minute idle average).

---

## Historical measurements (pre-`1.0.0`)

*The sections below are preserved for historical comparison across earlier releases and Node.js versions. They are superseded by the `1.0.0` runs above.*

### `0.7.1` candidate-12/13 (2026-12-21, Node `26.15.0`)

| Metric | Result | Budget / note |
| --- | ---: | --- |
| Combined idle CPU (300.7 s) | 0.016% | `< 1%` over 5 min (PASS) |
| Initial tool definitions | 955 tokens | `< 2,000` (PASS) |
| Warm discovery p95 | 0.93 ms | `< 10 ms` (PASS) |
| Idle host working set | 100.6 MB | `< 150 MB` (PASS) |
| Stop acknowledgement | 148 ms | `< 1 s` (PASS) |
| Crash recovery | 2,031 ms | `< 10 s` release budget (PASS); exceeded `2 s` engineering target on that run |
| Signed-in Opera table reads (candidate-13, n=3) | 4,099.5 / 4,143.6 / 4,056.9 ms | Individual consented task durations (median 4,099.5 ms; too few samples for p95) |

### Full 5-minute idle run (2026-12-16, Node `26.15.0`, source host)

| Metric | Result | Budget |
| --- | ---: | ---: |
| Initial tool definitions (`o200k_base`) | 955 tokens | `< 2,000` |
| Warm discovery p95 | 0.80 ms | `< 10 ms` |
| Idle MCP host working set | 103.5 MB | `< 150 MB` |
| Idle engine working set (point sample) | 28.0 MB | Recorded |
| Combined idle CPU (5 min, 204 samples) | 0.014% | `< 1%` |
| Crash recovery | 3 ms | `< 10,000 ms` |
| Emergency-stop acknowledgement | 131 ms | `< 1,000 ms` |

### Short `perf:budget` snapshots (2026-12-14 to 2026-12-15)

| Run | Node | Initial tokens | Warm p95 | Host WS | Idle CPU (5 s sample) | Crash recovery | Stop ack |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2026-12-14 (Phase 8) | `26.3.0` | 955 | 1.17 ms | 90.1 MB | 0.026% | 476 ms | 181 ms |
| 2026-12-15 (Phase 8 follow-up) | `26.3.0` | 955 | 1.38 ms | 104.3 MB | 0.011% | 395 ms | 383 ms |
| 2026-12-15 (MSVC bundle) | `26.15.0` | 955 | 1.16 ms | 95.9 MB | 0.062% | 3 ms | 54 ms |

*(Note: an early 2026-12-14 figure of "7.4 MB engine working set" misidentified `conhost.exe` as the engine; matching by process name measured ~27–28 MB idle.)*

### Earlier `0.4.0`–`0.6.0` matched visible-browser runs (Node `26.3.0`)

| Release | Initial tokens | Native catalog baseline | Warm p95 | Host WS | Workflow token reduction |
| --- | ---: | ---: | ---: | ---: | ---: |
| `0.4.0` | 930 | 48,920 | 0.713 ms | 90,516 KiB | 86.1% (658 vs 4,723) |
| `0.5.0` | 930 | — | 0.651 ms | 91,172 KiB | 85.9% (662 vs 4,705) |
| `0.5.1` | 930 | — | 0.875 ms | 91,880 KiB | 86.1% (662 vs 4,749; median task 668 vs 1,615 ms, 10/10) |
| `0.6.0` | 930 | — | 0.683 ms | 81,728 KiB | 88.6% combined (click 86.1%, form 90.2%, 20/20 trials) |

In the `0.5.1` and `0.6.0` fixtures, an unchanged observation used `2` tokens and a simple action acknowledgement used `1` token (full observation: `216`–`228` tokens, excluding MCP transport metadata).
