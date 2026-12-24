/** Enrolling a machine that may be enrolled already (decisions §70). */

import { ApiClient } from "@clipsync/client";
import { clearTrayCredentials, loadConfig, saveConfig, type AgentConfig } from "./config";

/**
 * Save a new device's config over whatever is there, keeping this machine's
 * own settings. Returns the device it replaced, for {@link retireDevice}.
 */
export async function saveEnrolment(config: AgentConfig): Promise<AgentConfig | null> {
  // One that can't be read is of no use to anyone: replaced, as before.
  const before = await loadConfig().catch(() => null);
  await saveConfig({ ...config, receiveFiles: before?.receiveFiles, receiveDir: before?.receiveDir });
  return before;
}

/**
 * Sign out the device a new enrolment replaced: its token and keys are gone
 * from here, so it could only linger in the device list, count against the
 * plan and be handed the key at the next re-key. After the background service
 * has moved to the new device, which would otherwise see itself revoked.
 *
 * Another account's device is left as it is, since that wasn't asked for. The
 * tray panel is told apart only by its server, so its device there is
 * forgotten and it enrols again in the new account.
 */
export async function retireDevice(
  before: AgentConfig | null,
  now: AgentConfig,
): Promise<"signed-out" | "still-signed-in" | "other-account" | null> {
  if (!before || before.deviceId === now.deviceId) return null;
  if (before.baseUrl !== now.baseUrl || before.userId !== now.userId) {
    await clearTrayCredentials();
    return "other-account";
  }
  return new ApiClient(before.baseUrl, before.token).revokeSelf().then(
    () => "signed-out" as const,
    () => "still-signed-in" as const,
  );
}
