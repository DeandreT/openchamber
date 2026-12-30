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
| `openchamber*`, `registered` | `openchamber-control/actions.ts` maps 107 canonical actions to 15 tools. The generated tool transform also registers the conditional `openchamber_interim`. | Enabled settings, role gates, actual dispatch, progress, errors and cancellation. The registry is never an allowlist. |
| `host/user`, `host/internal` | Control actions outside `ACTIONS_BY_TOOL`, including user Lead decisions and PR watches. | Keep these out of the agent bridge. Test indirect paths such as `wait.start` for PRs. |
| `role/*` | Worker rules and the private Lead review tool definitions. | Exercise parent ownership, worker fencing, dedicated reports, wait, wake and restart. |
| `hook/*` | Syntax trees of generated agent, review, failover, permission, shell and title setup fragments and the Devin provider entry. The Devin audit includes provider registration, event subscriptions and SDK, session and tool hooks. The audit reads string literals directly from generated `for...of` arrays and rejects unresolved hook arguments. | Test actual registration and invocation, including conditional hooks. Add new plugin sources to `registrations` when introducing them. |
| `event/*` | OpenCode `ServerDefinitions` from the installed schema, including session, form and permission events. | Verify translation in the shared UI, event order, replay and reconnect. The manifest covers wire names only. |
| `picker/*` | Bun scans production imports in `packages/ui/src` by module name. `ModelPickerList` also exports `ModelPickerCardBody`. | Test every use within each file, keyboard and touch, drafts, existing sessions, defaults, remote spaces and persistence. A new standalone control, barrel or imperative path needs explicit review. |

## Host and runtime status

| Host | Reference | Devin status and missing evidence |
| --- | --- | --- |
| Web | 2.12.1, managed OpenCode 2.6.7 | [Offline smoke](../../packages/web/opencode-server/DOCUMENTATION.md#local-devin-provider) covers build-agent sessions with simulated ACP, packed and split selectors, Ask confirmation, `projects.list`, transcript, reload, Stop and permission handling. Browser and live CLI behavior remain unverified. |
| Electron | 2.12.1, bundled server pin 2.6.7 | Same smoke using Electron in Node mode. Installed app launch, UI and native permissions remain unverified. |
| Mobile and relay | Hosted UI 2.12.1, mobile package 1.13.2 | Pending remote host identity, reconnect, touch controls and media transfer. The executing server owns the catalog. |
| VS Code | 2.12.1, client 2.6.7 | Pending extension bridge and actual server version. The client pin does not establish managed plugin support. |
| Separate native desktop | No workspace in this checkout | Unsupported here. Electron evidence cannot qualify another runtime. |

Devin CLI and SDK versions are unknown. No local ACP, Cloud ACP or Cloud REST v3 calls ran. Qualify each separately. External OpenCode and remote machines also need their own version and policy evidence. A REST session mode cannot confirm a model binding.

## Bridge checks

- Keep OpenCode in charge of tool calls. Use only the session's filtered schemas. Built-ins, MCP and guest tools vary by location and policy. Capture the effective set in a managed fixture, including file edits, shell, Git, worktrees, diffs and PR review. The static OpenChamber registry cannot prove these routes.
- Preserve `AgentToolPayload` from `agent-tool/call-context.ts` through `agent-tool/runtime.ts`. The host supplies tool identity, session, directory, message, call and pool fence. Keep the managed plugin approval before `secret.run`. Test Ask, Safety and Auto with inherited denies and cancellation. Never accept caller-supplied authorization.
- Confirm worker model and effort before sending. Check owned children and built-in subagents separately. Squad workers have restricted control actions and cannot call `openchamber_render`. Use an eligible owned child for HTML and OpenUI, including `awaitAnswer`, `answerLater` and one answer to the original turn after restart. Private review tools stay private.
- Exercise Lead brief, team, digest and publish, mixed children, workflows, schedules, knowledge, memory and notifications. Test queued selection snapshots, edit, reorder, take-back, stop versus steer, interruption during approvals and recovery without duplicate dispatch or reports.
- Test image, audio, video and file inputs, MIME and size limits, preview, voice, artifacts and output separately from `image.generate`. Verify guest model selection, routing, titles and compaction without implicit billable launches.
