# 654Global — Crew Pickup Voice AI Agent

## Live Test Agent

- **Agent Name:** 654Global — Crew Pickup Assistant
- **Agent ID:** `assistant-7a202304-9bee-4b89-a8f6-b26f873c6f4f`
- **Test Phone Number:** +1 (480) 536-7303

## Current Implementation Status

**Project Status:** In Progress

### Completed

- Telnyx Edge Function deployment
- Moovex integration
- iCabbi driver/vehicle integration
- Airport pickup instructions for 44 active airports
- AI agent HTTP tools
- AI voice agent and test telephony
- End-to-end testing of flight/trip lookup and airport pickup instructions
- Curbside Confirmation & Driver Notifications — completed and validated in test mode
- Live Dispatch Transfer — implemented and end-to-end tested (automated AI-to-human transfer with RingCentral IVR navigation via DTMF)
- Original Caller ID Preservation — implemented and verified end-to-end

### Ongoing Improvements / Production Considerations

- Production activation of curbside notifications, pending customer approval
- AI-collected call context handoff to dispatchers
- IVR fallback improvements and coordination with 654Global on direct dispatch routing
- Broader customer testing and production validation before rollout
- Additional RingCentral IVR resilience and broader outage/failover validation
- Human Transfers & IVR Failover (continued hardening)

## Implementation Progress

| Step | Capability | Status |
|------|------------|--------|
| 1 | Telnyx Edge Function Deployment | Complete |
| 2A | Moovex Integration | Complete |
| 2B | iCabbi Driver/Vehicle Integration | Complete |
| 3 | Airport Pickup Instructions | Complete |
| 4A | Three AI Agent HTTP Tools | Complete |
| 4B | AI Voice Agent & Telephony | Complete |
| 6 | End-to-End Voice Call Testing & Validation | Done |
| 5A | Curbside Confirmation & Driver Notifications | Done — Test Mode Validated |
| 5B | Human Transfers & IVR Failover | Done — Live Dispatch Transfer Tested |

**Testing Note:** End-to-end voice testing has confirmed that real flight/trip lookups and airport pickup instructions work. Other workflows still require implementation or additional validation.

**Scope Note:** The completed iCabbi integration does not imply that every desired real-time dispatch field, particularly ETA, is available or fully validated. Document API limitations separately where applicable.

---

# 654Global — Enterprise Customer Requirements

## Customer Goal

Build a natural, human-sounding AI voice agent to automate airport/hotel crew transportation inquiries, reduce live-agent workload, and improve pickup coordination.

## Phase 1 — Core Requirements (MVP)

1. **Natural Voice AI:** Answer incoming crew calls with a friendly, conversational, human-like voice.
2. **Flight & Location Identification:** Collect flight numbers, identify the correct reservation, and confirm the airport or hotel to resolve ambiguities.
3. **Pickup Instructions:** Provide location-specific pickup instructions across approximately 50 US locations.
4. **Real-Time Dispatch Integration (iCabbi):** Retrieve driver information, vehicle details, and estimated arrival time (ETA) through the iCabbi API.
5. **Curbside Confirmation:** Confirm the crew member is physically curbside before notifying the driver.
6. **Live-Agent Handoff:** Transfer booking requests, reservation changes, and unsupported inquiries directly to human agents, bypassing the existing IVR menu.
7. **Failover & Reliability:** Automatically redirect calls to the existing phone system if the AI agent becomes unavailable.

## Business Goals

| Metric | Target |
|--------|--------|
| Current Daily Call Volume | Approximately 500 calls/day |
| Initial AI Automation Target | 40% (~200 calls/day) |
| Long-Term AI Automation Target | 60% (~300 calls/day) |

*These are business targets, not achieved performance metrics.*

## Future Enhancements (Post-MVP)

- **Advanced Dispatch:** Integrate Samsara GPS for more accurate driver tracking.
- **AI-Assisted Bookings:** Support new reservations with human approval before confirmation.
- **Post-Trip Surveys:** Send SMS feedback surveys covering driver performance, cleanliness, and experience, subject to consent and compliance review.
- **SMS Migration:** Consolidate existing texting infrastructure onto Telnyx.
- **Analytics & Reporting:** Build dashboards for call volume, duration, outcomes, and agent performance.
- **Agent Evaluation:** Automated testing, prompt optimization, and ongoing performance improvements.
- **Security:** Explore caller identity verification and authentication.
- **Gradual Telephony Migration:** Progressively migrate call traffic from RingCentral/NICE CXone to Telnyx.

## Systems & Integration Resources

| System | Role in 654Global Operations | AI Agent Integration |
|--------|------------------------------|----------------------|
| Moovex | Central trip records, reservations, scheduling, driver assignments | Primary source for finding and identifying trips |
| iCabbi | Live dispatch, bookings, driver operations | Retrieve booking status, driver information, vehicle details, and ETA |
| Airport Pickup Guide | Instructions for 44 active airports | Provide pickup directions and location-specific rules |
| Make.com | Existing integration and automation workflows | Reference existing curbside coordination workflows |
| SimpleTexting | Crew tracking links and driver SMS notifications | Reuse existing workflows initially |
| RingCentral | Existing phone system and live-agent queues | Human escalation and failover |

> **Note:** The customer references approximately 50 US locations, while the currently identified pickup guide covers 44 active airports. Preserve this distinction until the final location coverage is confirmed.
