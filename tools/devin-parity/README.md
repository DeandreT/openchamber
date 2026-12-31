# Native Devin coverage

[The baseline](baseline.txt) lists the host contracts to check. Each line groups names under one key. All entries have **verified inventory only**. Devin execution is **pending** for each entry on each applicable host below. The offline check starts no server and makes no model requests.

From the repository root with Bun 1.5.0 and dependencies installed:

```sh
bun tools/devin-parity/inventory.ts
bun test tools/devin-parity/inventory.test.ts
```

Both fail on additions, removals and moves between groups. The second command also tests a changed hook loop, missing service actions, an unclassified action, an aliased picker import and exclusions for test files. Review each change, update the limits and evidence here, then regenerate with `bun tools/devin-parity/inventory.ts --update` and inspect the diff. A baseline update records discovery only. For a verified route, add a regression test and record the exact host, runtime versions, role and test here.

## Evidence and limits

| Group | Evidence from the generator | What still needs proof |
| --- | --- | --- |
| `openchamber*`, `registered` | `openchamber-control/actions.ts` maps 108 canonical actions to 15 tools. The generated tool transform also registers the conditional `openchamber_interim`. | Enabled settings, role gates, actual dispatch, progress, errors and cancellation. The registry is never an allowlist. |
| `host/user`, `host/internal` | Control actions outside `ACTIONS_BY_TOOL`, including user Lead decisions and PR watches. | Keep these out of the agent bridge. Test indirect paths such as `wait.start` for PRs. |
| `role/*` | Worker rules and the private Lead review tool definitions. | Exercise parent ownership, worker fencing, dedicated reports, wait, wake and restart. |
| `hook/*` | Syntax trees of generated agent, review, failover, permission, shell and title setup fragments and the Devin provider entry. The Devin audit includes provider registration, event subscriptions and SDK, session and tool hooks. The audit reads string literals directly from generated `for...of` arrays and rejects unresolved hook arguments. | Test actual registration and invocation, including conditional hooks. Add new plugin sources to `registrations` when introducing them. |
| `hook/devin/rpc` | `ctx.rpc.register` binds the `openchamber.devin` schema. `picker` lists enabled scoped routes, `selected` rechecks session selection and policy, and `confirmed` checks the submitted user message against the journal. These are location reads on the existing RPC endpoint, not agent actions. | Run the managed smoke on both rebuilt hosts. Check exact labels and scoped IDs, cached and Sidekick rates, session and message isolation, prior-turn evidence and policy removal. Reads must not start CLI work or create sessions. A confirmed configuration does not establish execution or charges. |
| `hook/devin/wake-rpc` | `leadPin` reads the originating Lead selection. `wakeOutcome` reads the managed result for one private Watch batch. `leadHistory` checks the managed history and queued receipts in one snapshot per admission check. | `bun packages/web/scripts/devin-smoke/wake.mjs` checks cold restart. `wake-scale.test.mjs` covers 334 direct turns and 511 queued follow-ups. A receipt alone cannot publish an answer or release a queued turn. |
| `hook/devin/queue-rpc`, `host/message-queue` | `queueIntent` checks the requested agent, scoped model and revision for capture. `queueOutcome` reads a specific message’s terminal result. The HTTP inventory records each method and path registered on the queue router. `stores/messageQueueDevin.ts` reads display intent before submitting plain text. | Use `bun packages/web/scripts/devin-smoke/run.mjs --queue-only` and repeat with `--electron` after rebuilding both hosts. Capture, HTTP acceptance and terminal ACP results are distinct. Neither RPC grants a tool or authorizes a worker. |
| `hook/devin/worker-rpc` | The agent action `models.resolveWorkers` returns owner-scoped references for local children. The plugin schema declares `resolveWorkers` for scoped worker choices and `bindWorker` for admission. Binding changes state. Neither method belongs to the read-only picker. | Separate worker proof must establish handler registration, ownership, revisions, permissions, fencing and execution. Schema inventory alone proves none of these. |
| `event/*` | OpenCode `ServerDefinitions` from the installed schema, including session, form and permission events. | Verify translation in the shared UI, event order, replay and reconnect. The manifest covers wire names only. |
| `picker/*` | Bun scans production imports in `packages/ui/src` by module name. The `devin` adapter feeds configuration, per-turn evidence and pre-send validation. `useDevinPicker` builds choices from `devin-options`. `DevinDetails` renders selection details and rates in the list and card. | Test every use within each file, keyboard and touch, drafts, existing sessions, defaults, remote spaces and persistence. A new standalone control, barrel or imperative path needs explicit review. |

Both managed 2.6.7 artifacts passed the [offline smoke](../../packages/web/opencode-server/DOCUMENTATION.md#local-devin-provider) with synthetic providers. The display checks covered exact scoped joins, cached and Sidekick prices, message isolation, no extra CLI or session activity and policy changes. Each scripted Lead dispatched two owned workers for `use gemini neon xhigh subagents`. All four workers per host confirmed the requested settings, read the isolated project and reported to the unchanged Lead. Duplicate idle notifications did not duplicate delivery. Denied and stale assignments sent no worker prompts. These operator checks use supplied idle notifications. The `session.prompt` hook rejected missing and stale pins. The session selection check in `sync/session-selection.ts` refused an unstamped retry on Devin in the isolated UI tests. Stop during prompt preparation blocked the same ID after restarting the managed server. A queued change of provider or agent did not deliver the rejected input. Separate managed Squad checks on both hosts used the shared controller database, observed one live notice and a read-only reply, and saw no new ACP prompts after approval removal and scheduler restart. Live accounts, operator event delivery and unscripted model decisions still need proof.

## Queued text scenario

`--queue-only` starts the real queue routes on a private loopback port, attaches the global event hub to the managed child and holds a synthetic ACP prompt open during capture. It checks ordinary delivery, multiline Unicode text after editing, take-back, cancellation, reorder, rejected context and files, a changed agent, a held publication and Stop. Two sessions use the same client key concurrently. One retains a cancellation while the other reconciles delivery after restart. The controller drops one successful prompt response only after reading its exact ID. Both the controller and child then restart on the same isolated data. The fixture expects three distinct queued prompt IDs, seven ACP prompts including the four initial turns and no repost after the lost receipt. It checks the requested route against `confirmed` for each queued ID, requires `queueOutcome` to return `complete` and replays the original client key after restart to verify the existing receipt. A stopped row needs an explicit Send. No busy steer is simulated.

The publication hold here exercises the queue callback only. For interactive Lead coverage, reuse the private profile across both launches and replace that callback with the real pending-decision and publication state. Check the owned child’s report and the Lead’s published answer before releasing the row. This scenario does not establish that ordering.

## Host and runtime status

| Host | Reference | Devin status and missing evidence |
| --- | --- | --- |
| Web | 2.12.1, managed OpenCode 2.6.7 | [Offline smoke](../../packages/web/opencode-server/DOCUMENTATION.md#local-devin-provider) covers build-agent sessions with simulated ACP, packed and split selectors, Ask confirmation, `projects.list`, transcript, reload, Stop and permission handling. Browser and live CLI behavior remain unverified. |
| Electron | 2.12.1, bundled server pin 2.6.7 | Same smoke using Electron in Node mode. Installed app launch, UI and native permissions remain unverified. |
| Mobile and relay | Hosted UI 2.12.1, mobile package 1.13.2 | Pending remote host identity, reconnect, touch controls and media transfer. The executing server owns the catalog. |
| VS Code | 2.12.1, client 2.6.7 | Pending extension bridge and actual server version. The client pin does not establish managed plugin support. |
| Separate native desktop | No workspace in this checkout | Unsupported here. Electron evidence cannot qualify another runtime. |

The [configuration observation](../../packages/web/server/lib/devin/catalog/DOCUMENTATION.md) used CLI 3000.18.13 without a prompt. The managed smoke uses simulated local ACP. It cannot establish live tool use, Cloud ACP or Cloud REST v3 behavior. Qualify each separately. External OpenCode and remote machines also need their own version and policy evidence. A REST session mode cannot confirm a model binding.

## Bridge checks

- Keep OpenCode in charge of tool calls. Use only the session's filtered schemas. Built-ins, MCP and guest tools vary by location and policy. Capture the effective set in a managed fixture, including file edits, shell, Git, worktrees, diffs and PR review. The static OpenChamber registry cannot prove these routes.
- Preserve `AgentToolPayload` from `agent-tool/call-context.ts` through `agent-tool/runtime.ts`. The host supplies tool identity, session, directory, message, call and pool fence. Keep the managed plugin approval before `secret.run`. Test Ask, Safety and Auto with inherited denies and cancellation. Never accept caller-supplied authorization.
- Confirm worker model and effort before sending. Check owned children and built-in subagents separately. Squad workers have restricted control actions and cannot call `openchamber_render`. Use an eligible owned child for HTML and OpenUI, including `awaitAnswer`, `answerLater` and one answer to the original turn after restart. Private review tools stay private.
- Exercise Lead brief, team, digest and publish, mixed children, workflows, schedules, knowledge, memory and notifications. Test queued selection snapshots, edit, reorder, take-back, stop versus steer, interruption during approvals and recovery without duplicate dispatch or reports.
- Test image, audio, video and file inputs, MIME and size limits, preview, voice, artifacts and output separately from `image.generate`. Verify guest model selection, routing, titles and compaction without implicit billable launches.
