import { setTimeout as pause } from "node:timers/promises"

/** Retire a group created by spawning an owned detached desktop client. */
export async function retireClientGroup(pid, { signal = process.kill, wait = pause } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("invalid owned desktop process group")
  const group = -pid
  try {
    signal(group, "SIGKILL")
    for (let attempt = 0; attempt < 40; attempt += 1) {
      signal(group, 0)
      await wait(50)
    }
    signal(group, 0)
  } catch (error) {
    if (error.code === "ESRCH") return
    throw error
  }
  throw new Error("the original desktop process group did not retire")
}
