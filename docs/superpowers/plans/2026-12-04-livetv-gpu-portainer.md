# Live TV GPU switch for Portainer stacks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The *Grafikeinheit für Live-TV* switch (Admin → Live-TV → Einstellungen) also works when the stack is a Portainer stack (Git or web editor), without the admin editing any compose file.

**Architecture:** `compose.prod.yaml` gets two inert, variable-driven GPU lines on the `livetv` service. In a Portainer stack with API access (`PORTAINER_URL` + `PORTAINER_API_KEY` + `PORTAINER_STACK_ID`) the switch reads the stack env, sets or removes exactly two variables, and redeploys through the existing Portainer redeploy (it persists the env). With only the webhook (Portainer CE ignores webhook query parameters, so a webhook cannot set variables) the switch answers with the two `NAME=value` lines to add once in Portainer. The updater path for stacks the updater runs (generated overlay) is unchanged.

**Tech Stack:** Docker Compose, Fastify backend (TypeScript, vitest), SvelteKit web (vitest, svelte-check), Playwright e2e mocks, 7 locales.

**Spec:** This plan carries its own short design (owner approved "build it, should work for both" on 2026-12-04, after the proposal: compose lines driven by variables, switch sets them through the Portainer API, webhook falls back to copy lines, NVIDIA stays manual in Portainer).

## Design (short)

- **Why:** the owner runs FriendFlix as a Portainer stack from Git; the updater refuses foreign stacks, so the switch built in #370 was locked there and adding `compose.livetv-gpu.yaml` is impossible in a Git stack ("service livetv has neither an image nor a build context").
- **Compose (`compose.prod.yaml`, service `livetv`):**
  - `devices: ["${LIVETV_GPU_DEVICE:-/dev/null:/dev/ff-no-gpu}"]` – off: the host's /dev/null under a harmless extra name (no GPU, works on every host); on: `/dev/dri:/dev/dri`.
  - `group_add: ["10001", "${LIVETV_RENDER_GID:-65534}"]` – off: nogroup (owns nothing livetv can reach; compose rejects a duplicate entry, so not 10001 twice); on: the host's render group. A render gid of 10001 or 65534 is never written (livetv already has it): the variable stays unset.
  - The only values FriendFlix ever writes: `LIVETV_GPU_DEVICE=/dev/dri:/dev/dri` and `LIVETV_RENDER_GID=<integer 1..65535>`. Off = both names removed from the stack env.
  - Must keep working with the updater's generated overlay and with `compose.livetv-gpu.yaml` (compose merges `devices` / `group_add` lists) and must not trip the updater's livetv config checks (`config_mismatch` / `compose_config` in `updater/src/docker.ts`).
- **Switch in a Portainer stack (backend):**
  - API mode: `POST /api/admin/livetv/gpu {mode}`: `dri` needs a render node from the updater's `gpu` media helper (`mediaOp(ctx, {op:'gpu'})`, nodes carry `gid`); the gid of the first render node (`/dev/dri/renderD*`) is used; none → 409 `gpu_missing`; gid 0 only → 409 `gpu_group`. `nvidia` → 409 `gpu_manual_portainer` (NVIDIA stays a hand edit in Portainer). `off` → remove both variables. Then the existing Portainer redeploy with the stack env changed in exactly those two names, every other variable (including `FF_TAG`) sent back unchanged, so the switch never changes the image tag. Uses the existing single redeploy slot (`claimRedeploy`/`beginRedeploy`; busy → 409 `busy`) and the same audit pattern; the result `{ gpu, redeploy: true }` (HTTP 202).
  - Webhook-only mode: 409 `gpu_env_needed` with `{ lines: string[] }` (`dri`: the two lines with the detected gid; `off`: `[]` and the instruction to delete both variables). No call to Portainer.
  - Neither API nor webhook configured: 409 `foreign_stack` as today.
  - State for the card (GET, existing livetv admin state): in API mode read the stack env (`GET /api/stacks/{id}`) to report the choice (`dri` when `LIVETV_GPU_DEVICE=/dev/dri:/dev/dri`, else `off`; any other value of that name = `manual`, the switch read-only); whether livetv really got the unit comes from livetv's own report (`sys.gpu.devices`, already in the state). Never send a gid, a path or Portainer data to the web beyond `mode`/`manual`/`applied`/`error` codes.
- **Web:** the GPU card stops being locked for a Portainer stack: API mode works like the own-stack switch (*Übernehmen* → "Portainer setzt Live-TV neu auf", progress through the existing redeploy view or a simple running state); webhook mode shows the lines with a copy button and the hint where to add them (Portainer → Stack → Environment variables → then *Update the stack*). NVIDIA option shows the manual hint in Portainer stacks. Texts in all 7 locales.
- **Out of scope (report only):** `hookWithTag` (FF_TAG as webhook query) has no effect on Portainer CE; not changed here.

## Global Constraints

- Never give the Docker socket to web, backend, gateway or livetv.
- Never write "Netflix" or "Seerr" in user-facing text; request service = "Wunsch-Dienst" in German Admin/Systemcheck.
- Placeholder hosts only (example.com, 192.0.2.x); fictional names only.
- Secrets: never log or return the Portainer API key, the webhook URL, Portainer's message text or a stack env value other than the two GPU names FriendFlix owns; only fixed codes and HTTP statuses.
- Locales: 7 (de, en, es, fr, it, pl, tr) with identical key order; "…" not "..."; German "du".
- UI: animate only transform/opacity, never scale text, nothing may jump, 44 px targets.
- Web statements coverage stays ≥ 94 %.
- Agents run only typecheck, the specific tests they touched, build and lint; CI runs the rest. Never `git stash`, never `git add -f .superpowers`. Commits end with the session trailer given in the dispatch.
- CHANGELOG: one bullet under `## [Unreleased]` (the release workflow cuts it), docs updated (docs/livetv.md "GPU").

## Review Focus

1. A Portainer stack env that already has other variables (including `FF_TAG`, `BIND_ADDR`, secrets): all sent back unchanged, order kept, only the two GPU names touched.
2. Portainer 2.27 replaces the env with what is sent (an omitted env wipes it): the GPU redeploy always sends the full env array.
3. Host without /dev/dri: `off` must keep starting livetv (the /dev/null default), and `dri` must be refused before any redeploy.
4. Own (updater-run) stacks: the new compose lines are inert and the generated overlay / manual overlay still apply; the updater's config drift check does not fire.
5. Webhook-only mode never calls Portainer and never claims the redeploy slot.

---

### Task 1: Compose lines + updater compatibility

**Files:**
- Modify: `compose.prod.yaml` (service `livetv`), and `compose.yaml` if it defines `livetv` the same way (check).
- Check / modify: `updater/src/docker.ts` drift check, `updater/src/livetvGpu.ts` if the merged config changes what it verifies; their tests in `updater/test/`.
- Test: whatever test renders or asserts the compose files (search `compose.prod.yaml` under `backend/test`, `updater/test`, `scripts/*.test.mjs`).

**Interfaces:**
- Produces: the variable names `LIVETV_GPU_DEVICE` (on-value exactly `/dev/dri:/dev/dri`) and `LIVETV_RENDER_GID` (integer string 1..65535); defaults as in the design.

- [ ] Step 1: Add a test asserting the `livetv` service in `compose.prod.yaml` has exactly `devices: ["${LIVETV_GPU_DEVICE:-/dev/null:/dev/ff-no-gpu}"]` and `group_add: ["10001", "${LIVETV_RENDER_GID:-65534}"]` (if `docker compose` is available locally, also `docker compose -f compose.prod.yaml --profile livetv config` renders with and without the two variables; otherwise a text/YAML assertion).
- [ ] Step 2: Add a test (updater) that the drift / config check accepts the rendered livetv config with the defaults, with the generated dri overlay merged, and with the two variables set.
- [ ] Step 3: Implement the compose change with a comment block (what the two variables are, that the switch sets them in a Portainer stack, never edit by hand unless without the switch).
- [ ] Step 4: Run the touched tests + `npm run typecheck -w updater`; commit.

### Task 2: Backend – the switch in a Portainer stack

**Files:**
- Modify: `backend/src/channel.ts` (generalise `withTag` to a helper that sets/removes named variables, keeping `withTag` behaviour), `backend/src/updates.ts` (`redeployViaPortainer`/trigger: accept an env transform and a "keep the stack's FF_TAG" option for the GPU case), `backend/src/updater.ts` (`setLivetvGpu`: the foreign-stack path), `backend/src/livetv/adminRoutes.ts` (POST answer shapes, GET state with the stack env choice), `backend/src/livetv/gpu.ts` if helpful.
- Test: `backend/test/livetv-gpu.test.ts` (extend), `backend/test/` tests of channel/updates as touched. Test secrets via `cfg as testCfg` from `backend/test/helpers.ts`.

**Interfaces:**
- Consumes: Task 1 variable names and values.
- Produces for Task 3: `POST /api/admin/livetv/gpu` answers – 202 `{ gpu, redeploy: true }` (API mode started), 409 `{ error: 'gpu_env_needed', lines: string[] }` (webhook mode), 409 `gpu_missing` | `gpu_group` | `gpu_manual_portainer` | `busy` | `foreign_stack`, 502 `portainer` | `portainer_unreachable` (with the existing redeploy failure fields). GET livetv admin state: `updater.livetv.gpu` for a Portainer stack filled as `{ mode, chosen: true|false, applied, manual, error }` from the stack env (API mode) and livetv's report, plus `portainer: 'api' | 'webhook' | null` so the web knows which flow applies.

- [ ] Step 0: Updater: the generated dri overlay must never list 10001 or 65534 (base compose already has them; a duplicate group_add makes compose refuse livetv). Drop those gids from the detected list before `renderOverlay` (if nothing is left, the overlay has only the remaining ids or, when none remain, gives `devices` with no extra group: decide the smallest change that keeps `parseOverlay`/`validGids` strict and add tests in `updater/test/livetv-gpu.test.ts`). Backend: same rule for `LIVETV_RENDER_GID` (10001 or 65534 detected → leave the variable unset, still set `LIVETV_GPU_DEVICE`).
- [ ] Step 1: Failing tests: env helper (sets both names, removes both on off, keeps every other entry and its order, keeps FF_TAG); API flow (GET stack → PUT git/redeploy body has full env with the two names, FF_TAG unchanged; web-editor stack uses PUT /api/stacks/{id} with the file); webhook flow returns lines, makes no fetch, takes no slot; no render node → gpu_missing before any Portainer call; nvidia → gpu_manual_portainer; busy slot → busy; audit `livetv.gpu` with mode and outcome only.
- [ ] Step 2: Implement.
- [ ] Step 3: Run the touched backend tests + `npm run typecheck -w backend` + lint on touched files; commit.

### Task 3: Web, locales, docs, e2e mock, CHANGELOG

**Files:**
- Modify: `web/src/lib/admin/livetv/GpuCard.svelte`, `web/src/lib/admin/livetv/state.ts` (+ `state.test.ts`), the 7 locale files (keys next to the existing GPU keys, same order everywhere), `e2e/mocks/admin.ts` (Portainer API and webhook variants), `docs/livetv.md` ("GPU": Portainer stacks section replacing "add an overlay by hand" for Portainer, NVIDIA stays manual), `CHANGELOG.md` (one bullet under Unreleased → Admin).

**Interfaces:**
- Consumes: Task 2 answers and state fields.

- [ ] Step 1: Failing unit tests in `state.test.ts` for the lock logic (Portainer API → unlocked; webhook → lines flow; neither → locked as today; manual value → read-only).
- [ ] Step 2: Implement the card: API mode – same controls as own stacks, running state while Portainer redeploys; webhook mode – after *Übernehmen* show the lines (monospace, copy button, 44 px) and the short how-to; NVIDIA in a Portainer stack – the manual hint.
- [ ] Step 3: Locales (7), docs, CHANGELOG, e2e mock.
- [ ] Step 4: Run `npm run typecheck -w web`, the touched web unit tests, the i18n key-order test, lint; commit.
