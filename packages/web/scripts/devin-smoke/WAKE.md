# Lead wake regression

Run `bun --no-env-file packages/web/scripts/devin-smoke/wake.mjs` from the checkout root with pinned Bun and Node on PATH, an already staged Web OpenCode 2.6.7 server and an isolated temporary root. Bun compiles a local ACP fixture. Node runs the loopback Web host with the verification network guard and its managed server.

Add `--electron` to run the host in Electron's Node mode against the staged Electron server. Use `--double` for two queued messages, or `--empty --double` for a direct Lead answer with no workers followed by two queued messages. The no-worker case skips the Watch checkpoint. All cases compare saved queue message IDs with the POST, persisted history and terminal receipt.

Keep the three cases above as controls. Run these additional cases on both hosts:

- `--empty --double --native` sends a successful ACP read before the direct answer.
- `--native` sends the same read after the private notes and before the host `lead.publish` call. Both native cases check the persisted provider-executed tool, its UUID, timestamps, empty input and JSON result. The publication receipt must name only the host call.
- `--early` pauses the original Lead after dispatch. Both children must finish, the Lead pin must still be active, and the read-only SQLite check must find the pending early retry with both reports and no delivery. The fixture then lets the original ACP turn finish. No additional report triggers the wake.

The first worker finishes while the second still works. When both reports form a real Watch delivery, the first Web process refuses the owner lookup at the HTTP transport layer. It checks for the delivery in read-only SQLite before refusing the request. This stops delivery before the synthetic POST and avoids dropping an acknowledgment or interrupting a provider prompt. The harness verifies successful idle for both workers and a queued follow-up before shutting down both processes.

A fresh host resumes the pending batch with normal transport. The Lead writes a private line, calls `lead.publish` and writes the final answer. Startup can take the normal 30-second Watch retry when the event stream reconnects before follower checks finish. The smoke checks ordered content, the completed tool result and the exact call-specific Chat marker. Before the queued POST, the observer requires matching receipt and marker reads and a published SQLite record. It records IDs and comparison results only. It checks the outgoing body, private turn record and sampled managed responses for the proof and authorization header values. A cancellation reminder gets one diagnostic reply and fails the check. After 20 seconds without delivery, the smoke checks for a persistent queue hold separately from a missing publication. Two more cold starts must preserve the transcript, marker, reports and prompt count. The final assertion still requires exactly one delivered follow-up with the original settings.

This checks persisted history, not mounted Chat rendering. The browser proof must separately verify that only the post-call text appears in Chat.

## Long Lead histories

Run `bun run --cwd packages/web test scripts/devin-smoke/wake-scale.test.mjs` for the offline queue and picker check. It generates 334 direct turns or 1 direct turn followed by 511 queued turns in memory. The queue reads managed history before and after saving its claim. Losing the first queued receipt between those checks must hold the follow-up even though the latest idle is unchanged. With intact history, the original message ID must settle once despite a lost acknowledgment and a duplicate enqueue.

This test substitutes the managed history snapshot and provider responses. The cold host scenarios above cover the packaged adapter and process restarts separately.
