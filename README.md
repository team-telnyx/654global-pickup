# 654global-pickup

AI voice agent for 654Global (airline crew ground transportation), built on
**Telnyx Edge Compute** with TypeScript.

## Status — Step 1: Edge Function scaffold + health endpoint

- `GET /health` → `{"status":"ok","service":"654global-pickup"}`
- No agent, Moovex, or iCabbi logic yet.

## Layout

```
src/index.ts      Edge Function entry point (default fetch handler + route table)
tests/            node:test unit tests
telnyx.toml       Edge deployment manifest (name, main, [edge_compute])
references/       Customer docs (gitignored — contain credentials)
```

## Commands

```bash
npm install                 # install dependencies
npm run typecheck           # tsc --noEmit
npm test                    # node --test tests/*.test.ts
npm run dev                 # local dev server (telnyx-edge dev)
npm run ship                # deploy to Telnyx Edge Compute (telnyx-edge ship)
npm run types               # regenerate TypeScript bindings (telnyx-edge types)
```

After the first `ship`, the CLI prints the function ID; the
`[edge_compute] func_id` value in `telnyx.toml` pins subsequent deploys to the
same function.

**Deployed function:**

- Function ID: `0a464265-4fed-426e-ad5a-a6476d5aac0c`
- Invoke URL: `https://654global-pickup-0a464265-4.telnyxcompute.com`
- Health check: `curl https://654global-pickup-0a464265-4.telnyxcompute.com/health`

## Secrets

Secrets are bound at deploy time, never committed:

```bash
telnyx-edge secrets add TELNYX_API_KEY "KEY..."
```

`.env.example` documents the variables; `references/` is gitignored because the
customer documents contain credentials.
