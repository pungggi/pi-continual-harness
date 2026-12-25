// The atomic write of the sidecar (profile-runtime.ts, writeProfilesFile): a
// temp file, then a rename. When the rename fails, the old file must be the
// same bytes as before and the error must reach the caller. The rename is
// mocked here: on disk, a rename that fails while the target stays readable
// is rare (a locked or read-only file on Windows).
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  listProfiles,
  putProfile,
  resetProfiles,
  setProfilesPath,
} from "../src/profile-runtime.js";
import { serializeProfilesFile, type ModelProfile } from "../src/profiles.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const profile = (key: string, text: string): ModelProfile => ({
  key,
  source: "tool",
  createdAt: 1,
  updatedAt: 2,
  appendSystem: text,
});

let dir: string;
let path: string;

beforeEach(() => {
  resetProfiles();
  dir = mkdtempSync(join(tmpdir(), "pi-ch-profile-atomic-"));
  path = join(dir, "harness-state.profiles.json");
  setProfilesPath(path);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the sidecar is written atomically: temp file, then rename", () => {
  it("when the rename fails, the old file is intact and the error is reported", async () => {
    const before = serializeProfilesFile([profile("test/cheap", "Be terse.")]);
    writeFileSync(path, before, "utf8");
    vi.mocked(rename).mockRejectedValueOnce(new Error("EPERM: operation not permitted, rename"));

    await expect(putProfile("test/full", { appendSystem: "Be complete." })).rejects.toThrow(
      "EPERM: operation not permitted, rename",
    );

    expect(readFileSync(path, "utf8")).toBe(before); // the old file, byte for byte
    expect(readdirSync(dir)).toEqual(["harness-state.profiles.json"]); // no temp file left
    expect(listProfiles().map((p) => p.key)).toEqual(["test/cheap"]); // memory follows the file
  });

  it("the next write goes through: one failed rename blocks nothing", async () => {
    vi.mocked(rename).mockRejectedValueOnce(new Error("EBUSY: resource busy, rename"));
    await expect(putProfile("test/cheap", { appendSystem: "a" })).rejects.toThrow("EBUSY");

    await putProfile("test/full", { appendSystem: "Be complete." });
    expect(JSON.parse(readFileSync(path, "utf8")).profiles.map((p: ModelProfile) => p.key)).toEqual(
      ["test/full"],
    ); // the failed put is not in it
  });
});
