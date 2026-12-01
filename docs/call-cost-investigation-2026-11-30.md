# 654Global Pickup Line — Telnyx AI Voice Assistant
## Technical Configuration & Actual Call-Cost Investigation
**Prepared:** 2026-11-30 · **Rev 2 (billing reconciliation)** · **Status:** Investigation only — no configuration changed, no calls placed
**Account verified:** all records below are from the Telnyx account bound to this workspace — user/org `ab122bdc-9c6e-4c30-809b-68978b33f4e9`, service owner `solutions@telnyx.com`. This account **does** host the production assistant (`assistant-7a202304-9bee-4b89-a8f6-b26f873c6f4f`, number **+1 480 536 7303**).

**Data sources used (all live API reads):**
- Usage detail records: `list_detail_records` for `ai-voice-assistant`, `inference`, `tts`, `stt`, `call-control`, `recording`, `sip-trunking`
- Assistant runtime config: `retrieve_ai_assistants`
- Conversations + transcripts: `list_ai_conversations`, `list_conversations_ai_messages`
- Monthly recurring charges: `retrieve_charges_breakdown` (Nov 2026)
- Published pricing: telnyx.com/pricing/inference-api (rev. 2026-11-03), telnyx.com/pricing/voice-ai-agents
- Code review of this repository (transfer/recording/SMS/config evidence)

> **Attribution caveat:** `list_detail_records` ignores the `assistant_id` filter for some record types (it returned records for test assistants). All assistant-attributed numbers below were joined by `conversation_id` (and time-window joins for insight records) against the 50 conversations confirmed to belong to the production assistant. Test-assistant records were excluded from all production math.

**Charge classification used in this report:** ✅ **Confirmed billed** (seen in a billing record with cost) · 🔶 **Estimated** (rate × observed usage) · ❓ **Not visible in API** (needs Telnyx/Sales confirmation).

---

## 1. Ten-question summary table

| # | Question | Verified answer (live config / billing evidence) | Actual measurement | Remaining unknowns |
|---|----------|--------------------------------------------------|--------------------|--------------------|
| 1 | **Which LLM model is the production assistant running?** | `moonshotai/Kimi-K2.6` on the Telnyx AI platform. `fallback_config: null`, `external_llm: null` (no external LLM). Assistant version `20261119T221629736271` ("Handoff line: stay-on-line"). | Read from `retrieve_ai_assistants` on 2026-11-30. Post-call insight extraction uses **Llama-3.3-70B-Instruct and GLM-5.3-Flash** in billing records (service tier `default`), while the insight group is configured as `GLM-5.3-Flash` — **discrepancy to reconcile** (see §5). | Whether Kimi-K2.6 availability is guaranteed (no fallback configured); which insight model is authoritative. |
| 2 | **How many tokens/cost per call? Is prompt caching used?** | ✅ **LLM tokens are billed separately** from the $0.05/min voice engine — confirmed by raw `inference` detail records that carry full cost fields. Account runs **service_tier=priority** (Kimi K2.6 rates: **$1.33/1M non-cached input, $0.16/1M cached input, $8.00/1M output**; Flex tier would be $0.665/$0.080/$4.00). Prompt caching is applied automatically — the system prompt is ~98% cache hits. | Nov 30 call: **1 LLM turn, $0.001086 confirmed billed** (4,575 prompt tokens → 4,512 cached @ $0.16/1M = $0.000722; 63 non-cached @ $1.33/1M = $0.000084; 35 output @ $8.00/1M = $0.000280). 30-day production total: **843,725 tokens / $0.2754 across 49 of 50 conversations** (the 1-s hang-up call made no LLM turn). | Nothing material — token costs are now visible in the API. |
| 3 | **Which TTS voice/engine, and what does it cost?** | Assistant TTS: **Telnyx Ultra** (`Telnyx.Ultra.f786b574-…`), `voice_speed: 0.9`, `speaker_boost: true`, `language_boost: English`, provider `telnyx`. The gateway's transfer filler is a **separate** Call Control `speak` (`service_level: "premium"`, same Ultra voice). Assistant's own TTS is inside the bundled assistant rate. | Filler TTS billed as a separate `tts_engine` record: Nov 30 call — **302 chars × $3.2e-5 = $0.009664 confirmed billed**. 30-day filler total: 39 records / 5,422 chars / **$0.1711**. | Whether the Ultra premium char rate varies by plan/volume. |
| 4 | **Which STT engine, and what does it cost?** | **`deepgram/flux`**, language `en`, no fallback STT, Telnyx-hosted. `noise_suppression: "disabled"`. Endpointing: `eot_threshold: 0.8`, `eot_timeout_ms: 5000`. | **No separate in-call STT charges found** — STT is inside the bundled assistant rate. Standalone `stt` records exist only for dev API usage ($0.005/min). | Whether noise suppression should be enabled for airport-noise environments (cost + quality tradeoff) — currently off. |
| 5 | **Transfer architecture: how does the caller reach dispatch, and what legs exist?** | Native AI `transfer` tool targets `sip:dispatch@654global-dispatch.sip.telnyx.com` with header `X-Caller-Number`, from `+14805367303` (`src/native-assistant/assistant.tools.phaseB.json:160-172`). Gateway actor (`src/voice/dispatch-handoff.ts`) answers, speaks filler, dials RingCentral **+1 850 574 2312** with caller-ID passthrough, sends DTMF "2", then bridges caller→RC. No SIP REFER in code. | Nov 30 timeline: transfer 16:33:39.71 → filler speak 16:33:41.91 → RC dial 16:33:42.07 → RC answered 16:33:43.88 → DTMF 16:33:55.03 → bridge 16:33:58.48 → hangups 16:34:43. Four telephony legs. ✅ **AI billing stops at the native transfer** (see Q9/§2): the assistant record closes at 16:33:41.0 (16 s `duration_sec`); only $0.002/min telephony legs continue during the dispatcher conversation. | None billing-critical. |
| 6 | **Who pays for the dispatcher (human) conversation?** | During the bridged dispatcher conversation the caller is on gateway connection `3092480375012722235`. Telnyx-side charges in this window are **telephony only**: assistant-out leg + gateway legs at $0.002/min each. ✅ The AI assistant generates **no additional charges** during the dispatcher conversation — its billing record closed at transfer. RingCentral-side charges are on 654Global's RC account (not visible here). | Nov 30 call: post-transfer window billed $0.0026 + $0.0022 + $0.0022 + $0.0020 across the four legs; zero AI minutes after 16:33:41. No sip-trunking records on production connections (all-leg costs are `call-control` at $0.002/min). | RC-side dispatcher seats/toll (out of scope for Telnyx). |
| 7 | **Recording: is the call recorded, what does it cost?** | Assistant platform config: `recording_settings: {enabled: true, channels: dual, format: mp3, stop_on_conversation_end: false}`. No recording is initiated by the Edge Function code. | Nov 30 call: **3 recording records, $0.0068 confirmed billed** — assistant-inbound 78 s ($0.0026, started 16:33:23 → **the greeting IS covered**), assistant-outbound transfer leg 62 s ($0.0021), gateway-inbound 62 s ($0.0021). Rate $0.002/min. 30-day totals: 92 records / 4,957 billed s / **$0.1656**. | Retention/consent requirements (654Global decision), not a billing unknown. |
| 8 | **How long are calls by flow?** (50 production calls, Nov 17–30) | **Instant transfer:** 32 calls, avg 18 s (13–33 s). **Trip lookup:** 7 calls, avg 65 s (26–141 s). **Directions:** 3 calls, avg 72 s (40–103 s). **Curbside attempt:** 5 calls, avg 121 s (101–157 s). Other: 3 (1-s hang-up; 174-s silence-heavy; 1 non-voice chat). | Full 30-day production sample (n=50). | Production volume mix going forward; whether silence-heavy calls become common. |
| 9 | **Actual billed cost per call, and where is billing shown?** | ✅ **Confirmed billing model:** assistant = **$0.05/min bundled voice engine** (orchestration + hosted STT deepgram/flux + hosted TTS Ultra), **60-s minimum, per-minute ceiling** — and **billing stops when the AI stops (at native transfer)**. LLM tokens **billed separately** (Q2 rates). Telephony **$0.002/min per leg**. Filler TTS billed per char. Recordings $0.002/min. Insight-generation billed (cost fields present, `service_tier=default`). | Nov 30 transfer call (78 s connected, ~16 s AI-active): AI **$0.05** (60-s min) + LLM **$0.001086** + telephony **$0.0090** (4 legs) + filler TTS **$0.009664** + recordings **$0.0068** + insight **~$0.0015** ≈ **$0.079 billed on this account** (RC-side separate). Full detail in §2. 60-s-minimum evidence: 16-s and 29-s calls both billed 60 s. | RC-side costs; insight model discrepancy (Q1). |
| 10 | **Curbside SMS: is it live, and does it cost anything today?** | **Not live.** `CURBSIDE_RELEASE_LIVE = false` (`src/data/airports.ts:143`); Make.com webhook integration in test mode only; **no `MAKE_CURBSIDE_*` vars in `telnyx.toml`** → deployed `confirm_curbside` returns `config_error` (observed live: "I can't have the driver come around from this call"). SMS sending would be Make.com-side. | **No SMS code in the repo; no messaging detail records attributed to the assistant.** Several numbers carry a $0.10/mo SMS MRC. | Make.com per-message costs, SMS number provisioning, A2P/10DLC registration before production use. |

---

## 2. Sample per-call cost breakdown — Nov 30 transfer call (reference call)

Conversation `de0d2e0b-3d44-4680-9596-5152918544cd` · assistant session `c28046e2-ecdb-11f1-8d9b-02420aef8fa1` · 78 s connected, **16 s AI-active**, transferred to dispatcher.

| Component | Basis | Billed | Classification | Evidence |
|---|---|---|---|---|
| AI voice assistant (orchestration + hosted STT + hosted TTS) | AI conversation 16:33:25.32 → 16:33:41.00 (16 s) → billed 60 s minimum | **$0.0500** | ✅ Confirmed billed | `ai-voice-assistant` record: `duration_sec` 16, `billed_sec` 60, cost $0.05 |
| LLM tokens (Kimi K2.6, Priority tier) | 1 turn: 4,575 prompt (4,512 cached / 63 non-cached) + 35 output | **$0.001086** | ✅ Confirmed billed | `inference` record (full cost breakdown fields) |
| Assistant inbound telephony leg | 78 s × $0.002/min | $0.0026 | ✅ Confirmed billed | `call-control` record |
| Assistant outbound transfer leg (→gateway) | 66 s × $0.002/min | $0.0022 | ✅ Confirmed billed | `call-control` record |
| Gateway inbound leg | 66 s × $0.002/min | $0.0022 | ✅ Confirmed billed | `call-control` record |
| Gateway outbound → RingCentral | 60 s × $0.002/min | $0.0020 | ✅ Confirmed billed | `call-control` record |
| Gateway filler TTS (premium, Ultra) | 302 chars × $3.2e-5 | **$0.009664** | ✅ Confirmed billed | `tts` record (rate `3.2E-5`/char, `use_case: tts_engine`) |
| Recordings ×3 (assistant-in 78 s, assistant-out 62 s, gw-in 62 s) | 202 s total × $0.002/min | **$0.0068** | ✅ Confirmed billed | `recording` records (all three start 16:33:23–16:33:39) |
| Assistant TTS (greeting etc.) | — | $0.00 visible | ✅ Bundled in $0.05/min | no separate assistant-TTS records |
| Insight generation (post-call summaries; Llama-3.3-70B + GLM-5.3-Flash, `default` tier) | ~9 records in window | **~$0.0015** | 🔶 Estimated (time-window join ±20 min; insight runs ~1 min+ after call end) | `inference` records, `insight-generation` usecase |
| **Total billed on this Telnyx account** | | **≈ $0.079** | | |
| RingCentral side (dispatcher seat/toll) | — | not visible from this account | ❓ Not visible | Dan/RC to confirm |

**Key billing facts (Rev 2):**
- ✅ **AI billing stops at the native transfer.** The assistant record closed at 16:33:41.0 (transfer at 16:33:39.71; hangups at 16:34:43). The ~62 s dispatcher conversation generated **zero** additional AI minutes — only $0.002/min telephony legs. (Rev 1's "full-call billing" claim is withdrawn.)
- ✅ The $0.05 is the **60-second minimum**, not the full call: AI conversation was 16 s, billed 60 s.
- ✅ **LLM tokens are billed separately** from the $0.05/min engine — confirmed by cost fields on raw inference records. Rev 1's "bundled" claim is withdrawn. Token cost is tiny at current scale ($0.001–0.018 per call; see §3) because prompt caching hits ~98% and outputs are short.
- Recordings cover the **entire** call including the greeting (recording starts 16:33:23, one second after call start).

---

## 3. Cost drivers — short vs long calls

From the 50-call production sample (Nov 17–30). AI minutes use the confirmed per-minute ceiling with 60-s minimum (e.g., 112 s → 2 billed min, 122 s → 3, 174 s → 3).

| Flow | n | Avg AI-active | AI engine billed | LLM tokens (observed avg) | Est. total/call (AI + LLM + 4 legs + filler TTS + recordings + insight) |
|---|---|---|---|---|---|
| Instant transfer | 32 | 18 s | $0.05 (min) | ~4,300 tok ≈ $0.001 | ≈ **$0.073** |
| Trip lookup | 7 | 65 s | $0.05–0.10 | ~12,000 tok ≈ $0.003 | ≈ **$0.09–0.14** |
| Directions | 3 | 72 s | $0.05–0.10 | ~10,000 tok ≈ $0.002 | ≈ **$0.09–0.14** |
| Curbside attempt | 5 | 121 s | **$0.15 (3 billed min)** | ~25,000 tok ≈ $0.006 | ≈ **$0.19** |

- **The 60-second minimum dominates.** Any call under 60 s costs $0.05 AI + ~$0.02 of everything else. 64% of production calls are instant transfers under 35 s → effective **~$0.075 flat per call**.
- **Minute boundaries matter:** 112 s bills as 2 minutes; **121 s bills as 3 minutes** (+$0.05). Confirmed by `billed_sec` on production records (112→120, 122→180, 174→180, 158→180, 141→180). Keeping calls under a minute boundary saves $0.05/call.
- **Post-transfer dispatcher time is billed as telephony only** ($0.002/min per leg) — not as AI minutes. Longer dispatcher conversations are cheap on the Telnyx side (RC side is the real cost there).
- **Filler TTS is a fixed $0.0097 per transferred call** (302-char filler), independent of call length.
- **Recordings add ~$0.005–0.007 per transferred call** (3 records ≈ 200 billed s at $0.002/min) and scale with post-transfer duration.
- **LLM token cost is immaterial at current prompt sizes** (~$0.001–0.018/call) but scales with conversation turns; long multi-turn calls (6–18 turns) reached $0.018–0.028 of tokens.

**Observed monthly totals (50 production calls / last 30 days, actual usage records; test assistants excluded):**

| Line | Records | Usage | Cost | Classification |
|---|---|---|---|---|
| AI voice assistant (prod assistant) | 50 calls | 3,900 billed sec | **$3.2500** | ✅ Confirmed |
| Telephony, gateway conn `3092480375012722235` | 51 | 1,962 billed sec | $0.0654 | ✅ Confirmed |
| Telephony, assistant conn `3092599363952706751` | 82 | 5,160 billed sec | $0.1720 | ✅ Confirmed |
| Filler TTS (gateway, `tts_engine`) | 39 | 5,422 chars | **$0.1711** | ✅ Confirmed |
| Recordings (both prod connections) | 92 | 4,957 billed sec | **$0.1656** | ✅ Confirmed |
| LLM tokens, production conversations (Kimi K2.6, Priority) | 107 inference records | 843,725 tokens | **$0.2754** | ✅ Confirmed |
| Insight-generation attributed to production calls (time-window join ±20 min) | 170 records | ~119,000 tokens | **$0.0343** | 🔶 Estimated |
| **Monthly production total** | | | **≈ $4.13** | |

Note: insight-generation across the **whole account** (including dev/test traffic) billed **$2.4011** over 3,910 records / 5,257,428 tokens in 30 days — production is only ~1.4% of it. If insight runs are enabled for high-volume dev assistants, that spend should be revisited before scaling.

**Monthly recurring charges (Nov 2026, `retrieve_charges_breakdown`):** contains **only phone-number MRCs** (production number +14805367303: $0.79 one-time + $0.474 partial MRC; dev/vanity numbers $0.79–$5.00/mo; SMS MRCs $0.10/mo where enabled). No AI/Compute usage line items appear there — usage is billed per the records above. Two numbers are owned by other service users (dev/test; excluded from production budgeting).

---

## 4. What Dan / Sales must validate

1. ~~Assistant billing window~~ — **resolved with direct evidence**: AI billing stops at the native transfer; the $0.05 is the 60-s minimum on a 16-s AI conversation; the dispatcher conversation adds no AI charges.
2. ~~Per-token pricing for Kimi-K2.6~~ — **resolved**: billed separately; Priority-tier rates confirmed in billing records ($1.33 / $0.16 / $8.00 per 1M). Remaining question: whether the account could/should move to the **Flex** tier (half the rates: $0.665 / $0.080 / $4.00) for production scale — ask Telnyx what tier qualifies and its latency tradeoff (Priority exists for voice latency).
3. **Insight-generation model discrepancy** — insight group is configured as `GLM-5.3-Flash`, but billing records show both `Llama-3.3-70B-Instruct` (`model_tier=large`) and `GLM-5.3-Flash` (`model_tier=small`). Reconcile which model(s) actually run, and confirm production insight settings (which extractions are enabled) before scaling — insight is the one AI line whose production share is an estimate.
4. **Recording requirements** — 654Global should confirm dual-channel MP3 recording of dispatcher calls, retention, and consent-notification obligations (recording is on by platform config and covers the full call).
5. **RC-side costs** — dispatcher seats/toll on RingCentral are outside this account; Dan should price the dispatcher conversation on the RC side (especially with caller-ID passthrough from non-local numbers).
6. **Production call-volume mix** — the 50-call sample is pilot traffic; Sales should model against expected real volumes per flow (instant-transfer vs curbside), including the minute-boundary effect (calls crossing 60/120 s boundaries cost +$0.05 each).
7. **Curbside SMS path** — if enabled: Make.com per-message costs, an SMS-enabled number, and 10DLC campaign registration for A2P compliance (not yet done).
8. **Gateway number** — confirm which phone number/hostname fronts the dispatch SIP URI on connection `3092480375012722235` for the monthly-cost view (not identifiable from usage records).

## 5. Missing permissions / data limitations encountered

- **`filter[assistant_id]` is ignored** by `list_detail_records` for `inference`, `call-control`, `recording`, and `tts` (it returns other assistants' records); it **does work** for `ai-voice-assistant`. Attribution must be joined by `conversation_id` (works server-side for `inference`) or `connection_id` (works server-side for `call-control`/`recording`/`tts`).
- **Insight-generation records have `conversation_id: null`** — per-call attribution is only possible via time-window joins against call end times (±20 min used here). Production insight cost is therefore an estimate; the account-level insight total is exact.
- **No arbitrary time-range filter** exists on `list_detail_records` (only `date_range` enums), so full-account scans were paginated at 50 records/page (max page size).
- **Cost fields ARE present on raw records** — an earlier Rev-1 finding that "no per-token cost appears" was an artifact of jq projections dropping fields. Always pull raw records for billing verification. (This is also why insight and inference costs are now resolvable.)
- `retrieve_charges_breakdown` covers monthly recurring phone-number charges only; it does not break out AI/Compute usage.
- One conversation id from earlier notes returned 404 (typo in notes; correct id `3de6cabf-2194-4f7f-9727-f62375790897` was used here).

## 6. Reference configuration (verified live)

- Production assistant: `assistant-7a202304-9bee-4b89-a8f6-b26f873c6f4f` — "654Global — Crew Pickup Assistant", number +14805367303 ↔ connection `3092599363952706751`
- Gateway/handoff connection: `3092480375012722235` (`sip:dispatch@654global-dispatch.sip.telnyx.com`)
- RingCentral destination: `+18505742312` (DTMF "2", dwell ~9.5 s)
- Assistant model: `moonshotai/Kimi-K2.6` (Priority tier) · TTS: Telnyx Ultra `f786b574-…` @ 0.9× · STT: `deepgram/flux` (en)
- Recording: dual-channel MP3, enabled at platform level, covers greeting → hangup
- Deployed gateway actor: `pickup-source-probe`, rev `ab9651ed6a25` (2026-11-30), `DISPATCH_GATEWAY_ENABLED="true"`
