# Spike S0 report: one agent, one hour, on a real app

Date: 2026-11-24. Branch `spike/s0`. Throwaway code is in `spike/`. Run artefacts (screenshots, SQLite, stream-json) stay on the VPS in `/root/spike-s0/`. They are not committed, because the target app is private.

## Setup (what actually ran)

| Piece | Spike choice |
|---|---|
| Target | Envoy at commit `e3d2ca3f`: browser build + engine in demo mode (seeded demo data). Built and run as **one Docker image** (`docker/envoy.Dockerfile`: node build → dotnet publish → aspnet runtime). A fresh container is a fresh data dir. |
| Screen | Own Xvfb `:30` (1280×800), Chromium for Testing in `--app` mode (no URL bar), fresh profile. |
| Hands/eyes | `@midscene/computer` 1.18.2 **as a library** (`agentForComputer`, libnut on the X display; no DOM). Model family `qwen3-vl`. |
| Vision model | `qwen3-vl:8b` (Q4_K_M) on Ollama 0.40.18 on Melih's PC over Tailscale. Midscene used the OpenAI-compatible endpoint. Screen descriptions used Ollama's native `/api/chat` (reason in §2). |
| Brain | `claude -p` (Claude Code 2.1.316, **Sonnet 5.5**), stream-json output. Only three tools: `--tools ""`, `--strict-mcp-config`, rover MCP only. Persona as `--system-prompt`, auto-memory off (`memory_paths: null` in init). |
| MCP | `mcp/server.ts`: `look()`, `act(instruction)`, `report_finding(...)`. Every call is auto-logged to SQLite + JSONL with: screenshot, description, screen match, Midscene sub-steps (+ the screenshot each plan saw), timing split, Midscene and vision tokens. |
| Matcher | Structural JSON description → canonical string → `Xenova/multilingual-e5-small` (transformers.js, CPU) → cosine to known screens → match or new. |
| Run | `scripts/run-discovery.sh 60`. Persona: "curious first-time user, explore everything, report anything broken". 13:43–14:43 CET. At 13:53 I switched the matcher rule (see §4) and restarted the Claude session part. The session was resumed, and one in-flight step was lost. |

Noise on the box: during the hour the VPS also ran an Envoy CI job (load average up to 37 on 4 cores), and this orchestrating session (Opus) used the same Claude account.

---

## 1. Usage burn

| | Value (60 min, 81 logged steps, 85 Claude tool calls) |
|---|---|
| Claude input per tool call | 16.4k tokens incl. cache. **Uncached + cache-write only 281.** ~98% of input is cache reads. |
| Claude output per tool call | **58 tokens** |
| Context at end of hour | 13.7k tokens. Tool results are compact text, so the 160k cutoff in §5.1 is far away. At this rate, one session would last ~10 h before needing a hand-over. |
| Session cost at API list price (as reported by Claude Code) | **$0.62 for the hour** (1.37M cache-read, 24k cache-write, 4.9k output) |
| 7-day limit | **6% before → 6% after.** Both sources agree: `/api/oauth/usage` (integer %) and the stream-json `rate_limit_event` (`seven_day.utilization` 0.06 in all 24 parts). |
| 5-hour limit | **Not reported.** `five_hour` was `null` all hour and no 5-hour `rate_limit_event` was emitted. Either the account currently has no 5-hour window, or it isn't exposed. |

Reading: one Sonnet agent-hour used **less than 1% of the weekly limit**. That share is below the 1% resolution of the only figures available, even with a second (Opus) session on the account at the same time. Claude is not the bottleneck; local vision is (§2).

Caveat for §11 (caps): limit figures arrive as whole percent (OAuth endpoint) or two decimals (stream event). That's fine for "pause at 60%". But **Rover's share per agent-hour can't be measured from the account figures**. Measure it from tokens/cost per call, as this spike did.

## 2. Latency per step

All step figures are in ms. "Claude decision" is the gap between the end of one tool call and the start of the next, i.e. Claude's inference plus overhead.

| Segment | n | p50 | p95 | mean |
|---|---|---|---|---|
| Claude decision | 62 | **1,419** | **2,770** | 1,680 |
| `act()`: Midscene execute (plan → locate → action, with replans) | 73 | **13,456** | **137,286** | 29,136 |
| `look`/after-act describe (vision) | 81 | **9,566** | **19,041** | 10,353 |
| Screenshot | 81 | 357 | 768 | 1,031 |
| Embed + match (CPU) | 81 | 67 | 231 | 96 |
| Whole tool call | 81 | 23,540 | 125,411 | 38,283 |
| Wall per step (decision + tool) | 81 | **24,095** | **125,411** | 39,569 |

Midscene inside `act()`: 236 planning calls (**3.2 per act**; each plan does one atomic action, then replans to check), plan call p50 4.5 s / p95 11.1 s, ~9.9k prompt tokens per plan call (2.33M prompt / 109k completion over the hour, all local).

Findings:
- **Throughput is ~80 steps/hour**, set by the vision model. Claude takes ~5% of step time.
- `qwen3-vl:8b` is a thinking model on this Ollama build. On the OpenAI-compatible endpoint it thinks even with `reasoning_effort: none`. On native `/api/chat`, `think:false` cuts the thinking but doesn't remove it. A describe still produced ~1,300 completion tokens for ~120 tokens of JSON (avg 1,315 completion vs 1,329 prompt), i.e. ~8–10 s.
  - An **instruct (non-thinking) Qwen3-VL tag** should roughly halve the describe time and shorten plan calls. Not tried: it would have meant pulling a new model onto Melih's PC.
- Long tails come from Midscene replanning: 3 acts hit the 8-cycle limit, and some multi-goal instructions took 1.5–3 min.
- During the route test, one Midscene plan call **overflowed Ollama's 16,384-token context** (`request (16430 tokens) exceeds the available context size`). Long replans need `num_ctx` ≥ 24k on the model server.

## 3. Midscene sub-steps: yes, exposed programmatically

`agent.dump.executions[*].tasks[*]` holds every atomic step of an `aiAct`, in order, with status, timing, token usage and output. Each is a `Planning/Plan` task (thought + planned action + a **`yamlFlow`** entry), a `Planning/Locate` (prompt, pixel centre and rect), and an `Action Space/<Tap|Input|KeyboardPress|Scroll|ClearInput>` task with its parameters. Each plan task also carries the screenshot it reasoned on (`uiContext`), which the server saves.

Evidence, from step 9 of the run (`act("type \"Hello\" in the chat input and press Enter")`), as logged by the server:

```json
[{"type":"Planning","subType":"Plan","ms":11109,"thought":"Typing \"Hello\" into the chat input field",
  "actions":[{"type":"Input","param":{"value":"Hello","locate":{"center":[810,697],"description":"the chat input field","rect":{"left":448,"top":680,"width":724,"height":33}}}}],
  "yamlFlow":[{"aiInput":"","value":"Hello","locate":"the chat input field"}],"screenshot":"shots/0009-plan0.png"},
 {"type":"Planning","subType":"Locate","prompt":"the chat input field","center":[810,697]},
 {"type":"Action Space","subType":"Input","ms":2342,"param":{"value":"Hello","locate":{"center":[810,697]}}},
 {"type":"Planning","subType":"Plan","ms":4041,"thought":"Pressing Enter to send the message \"Hello\"",
  "actions":[{"type":"KeyboardPress","param":{"keyName":"Enter"}}],"yamlFlow":[{"aiKeyboardPress":"","keyName":"Enter"}],"screenshot":"shots/0009-plan1.png"},
 {"type":"Action Space","subType":"KeyboardPress","ms":1019,"param":{"keyName":"Enter"}},
 {"type":"Planning","subType":"Plan","ms":4785,"actions":[],"output":"Hello message sent successfully","screenshot":"shots/0009-plan2.png"}]
```

- 33 of 73 acts in the run had more than one atomic action, and all of them were captured this way. Action totals: 115 Tap, 24 Scroll, 17 Input, 8 KeyboardPress, 2 ClearInput, 3 planner `Error`.
- Repro steps can therefore be rebuilt from atomic actions (Midscene YAML for replay, or coordinates plus locate prompts). Typed text is exact (`value`).
- Read `dump.executions` from the index before each call: `onTaskStartTip` and dump listeners exist too, but the dump is the easiest.
- **One gap matters for the map.** Only the screen *after* an `act()` gets described and matched. When Claude sent a multi-goal act ("click each rail item…"), Calendar, Data and Marketplace were passed through but never became map nodes.

## 4. Description stability

Experiments (`analysis/routes.ts`, `stability.ts`, `stability-eval.ts`; ground truth checked by eye):
- **A. Same pixels:** 5 screens (Calendar, Data, Notifications, Marketplace dialog, Settings), each described 5× with each prompt at temperature 0 and 0.7.
- **B. Revisits by route:** the same 5 targets reached 3 ways each: rail click from Chat, rail click from Vault, browser Back after leaving. Three arrivals landed elsewhere (one act failed on context overflow, two Backs went to a different page), so B has 15 arrivals on 7 true screens.
- **C. The hour's 81 observations**, re-derived offline.

Prompts compared (`mcp/vision.ts`):
- `prose`: 3–5 sentences.
- `json`: fixed fields `app_area`, `screen_kind` (closed list), `title`, `nav_selected`, `overlay`, `regions`, `primary_controls`, `anomalies`; Ollama `format:"json"`.

Embedded variants: `prose`; `json_full` (whole JSON); `json_core` (area, kind, title, nav, overlay, regions); `json_id` (area, title, overlay).

"Same screen" below is the share of observations whose label lands in a single cluster. Matcher: compare against each screen's first observation; threshold in brackets.

| | prose | json_full | json_core | json_id |
|---|---|---|---|---|
| A, temp 0: distinct texts for 5 screens × 5 runs | 7 | 8 | 6 | **5** |
| A, temp 0: same screen (0.97–0.98) | 100% | 100% | 100% | 100% |
| A, temp 0.7: distinct texts | 25 | 24 | 19 | 6 |
| A, temp 0.7: same screen (0.97) / clusters for 5 screens | 48% / 17 | 96% / 6 | **100% / 5** | 96% / 6 |
| B, routes: same screen (0.98), clusters for 7 screens, mixed clusters | 93%, 8, 0 | 100%, 7, 0 | 100%, 7, 0 | **100%, 7, 0; 7 distinct texts = exact** |
| B, routes: margin (lowest same-screen sim − highest cross-screen sim) | 0.019 | 0.011 | 0.009 | 0.022 |

Run-level matching (C):
- The first rule, **single-link over all members at 0.96, chained the whole hour into 4 screens**: every wizard step and the main chat became one screen. That misled Claude live and was switched mid-run.
- Comparing against the first observation at 0.985 gives 17 screens. It has one duplicate (chat) and one over-merge ("Settings" covers several settings sub-pages, which the description names only by the page title).
- e5-small puts every structural string at cosine 0.93–0.98, so **the usable threshold band is narrow (~0.97–0.985)** and must be calibrated per embedder.

What made it stable:
1. **Structured JSON with a closed vocabulary, at temperature 0** (Ollama: `format:"json"`, `think:false`). Prose varies even at temperature 0 and fails badly at 0.7.
2. **Embed only the structural fields**, not controls or free text: `json_core` was the only variant that kept a positive margin at temperature 0.7.
3. **Identity fields (area + title + overlay) were byte-identical across all three routes** to the same screen. An exact-key lookup would have been 100% here without any embedding.

What still breaks, from the hour's data:
- **Content leaks into `title`.** A chat's title is the user's message ("hello", `a.repeat(3000)`), and Calendar's title is "November 2026".
- **Area wording drifts** ("privacy & vault" / "privacy vault"; the same dialog was described as "connected apps", "connect apps" and "account").
- **Banners get named as overlays** ("nothing matched").

Spec §7.3 already anticipates the fixes: give the model the map's vocabulary, freeze the clock (§7.5), and use the grey-zone vision check.

Recommended rule for M1:
1. Exact match on normalised (area, kind, overlay).
2. Within that bucket, e5 on `json_core` at ~0.98 against each screen's canonical.
3. Otherwise grey zone.
4. Never single-link.

## 5. Grounding quality (qwen3-vl:8b doing locate)

Method: each of the 115 taps in the run was drawn on the screenshot its plan saw (`analysis/taps.py`, review sheets in `/root/spike-s0/taps/`) and judged by eye against the locate prompt.

| | Count |
|---|---|
| Taps reviewed | 115 |
| On target | **107** (93%) |
| Borderline (clicked the label next to a toggle; or no such element existed and it clicked the nearest text) | 2 |
| Clear misses | **6** (5%) |

The misses:
- 2× the wrong neighbouring item in a narrow icon rail or sidebar ("Account" → hit Settings; "General" → hit the Chat rail icon).
- 2× an input field clicked ~45 px too low, on the validation banner under it.
- 2× a hallucinated target: a "toggle on the Chat model card" in empty space, and a "close button" on a page that has none.

Several more taps hit the very edge of small buttons ("Add") and still worked. At the `act()` level, 6 of 73 acts (8%) failed:
- 3 hit the replan limit;
- 2 were malformed model output (`XML parse error: Incomplete planning response`);
- 1 was a correct "element not found".

No wrong-screen navigation went unnoticed: Midscene's replan saw the result and either corrected it or said so.

Verdict: **a dedicated locate model is not needed for M1** at this quality. The spec already allows separate locate/insight models, which is the right lever if a target has dense icon rails. Worth adding to the defaults:
- a "verify after tap" check (Midscene already replans), and
- a retry budget per act.

Speed matters more than accuracy here (§2).

## 6. Evidence images in a private repo

Created private `mtopcu1/roverqa-scratch`, pushed `evidence/s0/welcome.png` to branch `rover-evidence`, and opened issue #1 with five link styles.

- GitHub's rendered HTML (`body_html`) keeps all five `<img src>` **un-proxied** (no camo), pointing straight at `github.com/<repo>/blob|raw/...` or `raw.githubusercontent.com`. So the viewer's browser fetches them with its own session.
- Anonymous fetches of all URLs return **404**: nothing leaks.
- `raw.githubusercontent.com` with a token returns the PNG.
- `github.com/.../raw/...` with an API token returns 404. That route needs a browser session cookie, which this headless spike doesn't have, so **actual on-screen rendering for a logged-in member could not be verified here**.
- GitHub's documented behaviour, and common practice, is that `blob/...?raw=true` / `raw/<sha>/...` images render for logged-in users with repo access. They won't render in email notifications or for people without access.
- **Not done: deleting the scratch repo.** The `gh` token on the VPS lacks the `delete_repo` scope (`HTTP 403 Must have admin rights`).
  - Melih: open <https://github.com/mtopcu1/roverqa-scratch/issues/1> to see which of A–E render (expected: A, B, C; D maybe; E no).
  - Then delete with `gh auth refresh -h github.com -s delete_repo && gh repo delete mtopcu1/roverqa-scratch --yes`.

Recommendation: link evidence as `https://github.com/<repo>/raw/<commit-sha>/<path>`. That's style C: pinned to a commit, so it survives branch rewrites. User-attachment uploads (the drag-and-drop CDN) have no API, so the evidence branch in §9 is the right mechanism.

## 7. Findings in Envoy (report only; nothing filed)

Rover filed 4 suspects. I checked each screenshot by eye:

| # | Rover's claim | Sev | Verdict after looking at the screenshot |
|---|---|---|---|
| 1 | Setup → Privacy & vault → Envoy PIN: a valid matching 6-digit PIN gives "Could not save the PIN." with no explanation | P2 | **Plausible, real UX defect.** The error is shown. In the browser build the vault is desktop-only (another screen says so), so the bug is that the wizard offers an Envoy PIN in the browser and then fails with an unhelpful message. |
| 2 | Notifications → an item offered under the "Unsubscribe" filter → Unsubscribe in chat → Confirm gives "Unsubscribe is not available for this message × unavailable" | P3 | **Plausible.** The action is offered, then refused after confirming. Could be a demo-data stub. |
| 3 | Email reply dialog "sends with an empty body" and closes silently | P3 | **False positive.** The draft was prefilled ("Hi Samir, Thanks for your note…"), and "Sent to the demo outbox." was shown afterwards. |
| 4 | Chat search for "Hello" finds nothing although a "Hello" chat exists | P3 | **False positive.** The screenshot shows the "Hello" chat listed under the search box. Claude misread the description of the main pane. |

Also seen, not reported by Rover:
- Long-input chat titles (`a".repeat(3000)`) are handled fine.
- "Run setup again" from Settings works.
- The engine container fetches model metadata from a CDN in demo mode. The CI lane blocks egress; the spike container did not.

**Precision 2/4.** Because Claude works from text descriptions only, it over-trusts gaps in them. This makes the §9 repro check essential, and it should include a **vision verification of the claimed "actual"** (one insight call: "does the screen show X?") before anything reaches dedupe.

## 8. Other observations that affect the spec

- **Claude stops on its own.** In `-p` mode Sonnet ended its turn every 2–15 tool calls (24 session parts in 60 min), despite "never stop on your own" in the prompt. The harness resumed the same session (`--resume`), which kept context and cache.
  - Rover's agent needs this outer loop (or a Stop hook that re-prompts) as a first-class part, not an afterthought.
  - Each resume costs a small cache write.
- **Coverage drifted.** Without memory guidance, the persona re-ran the setup wizard and spent a long time in Settings. It never explored Calendar, Data or Marketplace beyond a pass-through. That supports the §8 discovery rule ("least-visited first") and a briefing from the map.
- **§12.1 Docker:** the target built and ran as a single image with no changes to Envoy, and a fresh container was a fresh deterministic start (~10 s). The agent side (Xvfb + Chromium + libnut + claude) ran on the host here. Chromium as root needs `--no-sandbox --test-type` (or a non-root user) to avoid infobars that pollute screenshots.

---

## Recommendations per spec section

| Spec section | Verdict | Change |
|---|---|---|
| §5.1 Brain on Claude subscription | **GO** | <1% of the weekly limit per agent-hour (Sonnet), ~$0.62/h list-equivalent, ~280 fresh input + ~60 output tokens per step. Add a built-in **continuation loop** (resume or Stop-hook re-prompt); `-p` sessions stop every few minutes. |
| §5.1 Context cutoff | **GO** | 13.7k context after an hour; the cutoff/hand-over rarely triggers at today's speed. |
| §5.2 Local vision | **CHANGE** | Works, but it is the bottleneck (~80 steps/h). Recommend an **instruct (non-thinking) VL model** and disabling thinking explicitly, `num_ctx` ≥ 24k, and the native-API caveat for Ollama. Setup should check the thinking mode and context size (`doctor`). |
| §5.2 Locate vs insight split | **GO (optional)** | 93% tap accuracy with one model; a separate locate model isn't needed for M1. |
| §6.2 `act()` / §6.3 auto-logging | **GO, with one CHANGE** | Sub-steps are fully available. CHANGE: run screen identification on **each Midscene plan screenshot** (or at least each one where navigation happened), not only after the act. Otherwise multi-goal acts skip screens. |
| §7.3 Screen identity (embedding) | **CHANGE** | See §4. Embed structural JSON fields; compare against the canonical, not single-link over all members; calibrate the threshold per embedder (it is ~0.985 for e5-small, not ~0.9). Use the identity fields (area + overlay) as a cheap pre-filter. |
| §7.2 Derived layer recomputable | **GO** | Proven in the spike: after changing the match rule, the server re-derived the map from stored embeddings. |
| §9 Findings flow | **CHANGE** | 2 of 4 suspects were false positives from text-only judgment. Add a vision check of the claimed symptom to the repro step. Evidence branch + `raw/<sha>/` links: GO, pending Melih's 1-minute visual check (§6). |
| §11 Usage monitoring | **CHANGE (small)** | Account figures are coarse (integer %), and `five_hour` can be null. Compute Rover's share from per-call tokens/cost; use the account % only for caps. |
| §12.1 Docker | **GO** | Target-in-container worked as-is. |
