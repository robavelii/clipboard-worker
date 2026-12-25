import { homedir, userInfo } from "node:os";
import { expect, it } from "vitest";
import { configPath } from "../src/config";

// Tests here run whole agents. One that saved its settings used to replace
// those of whoever ran the suite, and so unenrol their device.
it("keeps every test out of the settings of whoever runs it", () => {
  const real = userInfo().homedir;
  expect(homedir()).not.toBe(real);
  expect(configPath().startsWith(real)).toBe(false);
});
