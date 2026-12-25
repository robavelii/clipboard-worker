/** Give each test file a home folder of its own, so none can reach the real one. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const home = mkdtempSync(join(tmpdir(), "clipsync-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home; // what Windows goes by
for (const name of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_BIN_HOME"]) delete process.env[name];
afterAll(() => rmSync(home, { recursive: true, force: true }));
