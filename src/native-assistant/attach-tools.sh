#!/usr/bin/env bash
# Sync ALL assistant tools from src/native-assistant/assistant.tools.json.
# Inline tools (webhook/hangup/transfer) are not addressable by PUT /tools/{id};
# they are deployed through the assistant update endpoint with the full tools
# array. This replaces every inline tool with the local file's definitions and
# leaves all other assistant settings (instructions, voice, telephony) alone —
# update assistant.config.json separately for instructions.
#
# Usage: API_KEY=<telnyx key> bash src/native-assistant/attach-tools.sh
set -euo pipefail

ASSISTANT_ID="${ASSISTANT_ID:-assistant-7a202304-9bee-4b89-a8f6-b26f873c6f4f}"
API_KEY="${API_KEY:?set API_KEY from opencode config}"

API_KEY="$API_KEY" ASSISTANT_ID="$ASSISTANT_ID" python3 - <<'PYEOF'
import json, os, subprocess
BASE = f"https://api.telnyx.com/v2/ai/assistants/{os.environ['ASSISTANT_ID']}"
auth = ["-H", f"Authorization: Bearer {os.environ['API_KEY']}", "-H", "Content-Type: application/json"]

live = json.loads(subprocess.run(["curl", "-sS", BASE] + auth, capture_output=True, text=True).stdout)
assert "errors" not in live, live.get("errors")

local = json.load(open("src/native-assistant/assistant.tools.json"))["tools"]
assert len({t["type"] for t in local if t["type"] != "webhook"}) == len([t for t in local if t["type"] != "webhook"]), \
    "non-webhook tool types must appear at most once"

# Strip server-only fields, keep live ordering for tools that already exist,
# append any new ones from the local file.
live_clean = [{k: v for k, v in t.items() if k not in ("tool_id", "id", "shared")} for t in live["tools"]]
local_by_name = [
    (t.get("webhook", {}).get("name") if t["type"] == "webhook" else t["type"], t) for t in local
]
tools = list(live_clean)
deployed = set()
for name, tool in local_by_name:
    for i, t in enumerate(tools):
        t_name = t.get("webhook", {}).get("name") if t["type"] == "webhook" else t["type"]
        if t_name == name:
            tools[i] = tool
            break
    else:
        tools.append(tool)
    deployed.add(name)

payload = json.dumps({"tools": tools})
out = json.loads(subprocess.run(["curl", "-sS", "-X", "POST", BASE] + auth + ["-d", payload],
                                capture_output=True, text=True).stdout)
assert "errors" not in out, out.get("errors")
final = out["data"] if "data" in out else out
names = [t.get("webhook", {}).get("name", t["type"]) for t in final["tools"]]
print("Tools synced:", ", ".join(names))
print("Version:", final["version_id"])
PYEOF

echo "Done. Verify with: curl -H 'Authorization: Bearer <API_KEY>' https://api.telnyx.com/v2/ai/assistants/${ASSISTANT_ID}"
