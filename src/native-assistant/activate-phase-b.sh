#!/usr/bin/env bash
# Atomically switch the 654Global assistant between Option C and Phase B.
#
# The update is ONE assistant API request carrying BOTH `instructions` and
# `tools`, so the assistant is never left in an inconsistent intermediate
# state (e.g. gateway transfer destination with the old arm_ivr_option
# instructions, or vice versa).
#
# Usage:
#   API_KEY=<telnyx key> bash src/native-assistant/activate-phase-b.sh activate
#   API_KEY=<telnyx key> bash src/native-assistant/activate-phase-b.sh rollback
#
# activate  — Option C -> Phase B: transfer target becomes
#             sip:dispatch@654global-dispatch.sip.telnyx.com, the transfer
#             description stops instructing arm_ivr_option, and the
#             instructions stop telling the model to call it.
# rollback  — Phase B -> Option C: restores the live assistant exactly to the
#             committed baseline (assistant.config.json + assistant.tools.json,
#             version 20261119T013423820579).
#
# Both directions verify the live assistant's current mode first and refuse to
# run if it does not match, so a wrong-way flip (or a double apply) fails fast
# without touching anything.
#
# Run this BEFORE enabling/disabling DISPATCH_GATEWAY_ENABLED:
#   activate : assistant first, then enable the gateway flag.
#   rollback : assistant first, then disable the gateway flag.
set -euo pipefail

ASSISTANT_ID="${ASSISTANT_ID:-assistant-7a202304-9bee-4b89-a8f6-b26f873c6f4f}"
API_KEY="${API_KEY:?set API_KEY from opencode config}"
MODE="${1:?usage: $0 <activate|rollback>}"

API_KEY="$API_KEY" ASSISTANT_ID="$ASSISTANT_ID" MODE="$MODE" python3 - <<'PYEOF'
import json, os, subprocess, sys

MODE = os.environ["MODE"]
BASE = f"https://api.telnyx.com/v2/ai/assistants/{os.environ['ASSISTANT_ID']}"
auth = ["-H", f"Authorization: Bearer {os.environ['API_KEY']}", "-H", "Content-Type: application/json"]

OPTION_C_SIP = "+18505742312"
PHASE_B_SIP = "sip:dispatch@654global-dispatch.sip.telnyx.com"
C_CONFIG, C_TOOLS = "src/native-assistant/assistant.config.json", "src/native-assistant/assistant.tools.json"
B_CONFIG, B_TOOLS = "src/native-assistant/assistant.config.phaseB.json", "src/native-assistant/assistant.tools.phaseB.json"

if MODE == "activate":
    config_file, tools_file, expect_to, expect_marker = B_CONFIG, B_TOOLS, PHASE_B_SIP, "Call arm_ivr_option immediately BEFORE the transfer tool"
elif MODE == "rollback":
    config_file, tools_file, expect_to, expect_marker = C_CONFIG, C_TOOLS, OPTION_C_SIP, "Do not call arm_ivr_option"
else:
    sys.exit("mode must be 'activate' or 'rollback'")

live = json.loads(subprocess.run(["curl", "-sS", BASE] + auth, capture_output=True, text=True).stdout)
assert "errors" not in live, live.get("errors")
data = live.get("data", live)

live_transfer = next((t for t in data["tools"] if t.get("type") == "transfer"), None)
assert live_transfer, "live assistant has no transfer tool"
current_to = live_transfer["transfer"]["targets"][0]["to"]
current_instr = data["instructions"]

if MODE == "activate":
    if current_to == PHASE_B_SIP and "Do not call arm_ivr_option" in current_instr:
        print("Assistant is already in Phase B mode; nothing to do.")
        sys.exit(0)
    assert current_to == OPTION_C_SIP, f"unexpected live transfer target: {current_to}"
    assert "call arm_ivr_option immediately followed by the transfer tool" in current_instr, \
        "live instructions do not match the Option C baseline; refusing to activate"
else:
    if current_to == OPTION_C_SIP and "call arm_ivr_option immediately followed by the transfer tool" in current_instr:
        print("Assistant is already in Option C mode; nothing to do.")
        sys.exit(0)
    assert current_to == PHASE_B_SIP, f"unexpected live transfer target: {current_to}"
    assert "Do not call arm_ivr_option" in current_instr, \
        "live instructions do not match the Phase B baseline; refusing to roll back"

# Target instructions come from the local file verbatim.
target_instructions = json.load(open(config_file))["instructions"]

# Target tools: merge the local file's tool definitions into the live tool
# list by name (preserving live ordering and any server-side extras), the
# same merge attach-tools.sh performs.
local_tools = json.load(open(tools_file))["tools"]
assert len({t["type"] for t in local_tools if t["type"] != "webhook"}) == \
    len([t for t in local_tools if t["type"] != "webhook"]), "non-webhook tool types must appear at most once"

def tool_name(t):
    return t.get("webhook", {}).get("name") if t["type"] == "webhook" else t["type"]

tools = list(data["tools"])
deployed = set()
for tool in local_tools:
    name = tool_name(tool)
    for i, t in enumerate(tools):
        if tool_name(t) == name:
            tools[i] = tool
            break
    else:
        tools.append(tool)
    deployed.add(name)

payload = json.dumps({"instructions": target_instructions, "tools": tools})
out = json.loads(subprocess.run(["curl", "-sS", "-X", "POST", BASE] + auth + ["-d", payload],
                                capture_output=True, text=True).stdout)
assert "errors" not in out, out.get("errors")
final = out.get("data", out)

new_transfer = next(t for t in final["tools"] if t.get("type") == "transfer")
new_to = new_transfer["transfer"]["targets"][0]["to"]
assert new_to == expect_to, f"post-update transfer target mismatch: {new_to}"
final_instr = final["instructions"]
if MODE == "activate":
    assert "Do not call arm_ivr_option" in final_instr
else:
    assert "call arm_ivr_option immediately followed by the transfer tool" in final_instr

print(f"{MODE} applied atomically. New version: {final.get('version_id')}")
print(f"Transfer target is now: {new_to}")
PYEOF
