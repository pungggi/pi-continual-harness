// Item audience predicates (issue #51, Option C) — pure, so unit-tested
// directly. These functions are the ONE visibility rule every surface shares
// (injection selection, harness_list, the lessons digest, the outcome loop,
// status), so their contract is pinned here in isolation:
//
//   shared → visible under every model, an unknown key included;
//   model  → visible under the owner's binding key only, nothing when unknown;
//   absent audience IS "model" (legacy snapshots, old durable files).

import { describe, expect, it } from "vitest";
import { audienceOf, DEFAULT_AUDIENCE, duplicateKey, isVisibleTo } from "../src/audience.js";
import type { HarnessItem } from "../src/types.js";

type AudienceFields = Pick<HarnessItem, "audience" | "ownerModel">;

function item(over: Partial<AudienceFields> = {}): AudienceFields {
  return { ownerModel: "zai/glm-5.4", ...over };
}

/** An item as a corrupt snapshot would deliver it (bypasses the type). */
function corrupt(json: string): AudienceFields {
  return JSON.parse(json) as AudienceFields;
}

describe("audienceOf", () => {
  it("reads an absent audience as the default (model)", () => {
    expect(DEFAULT_AUDIENCE).toBe("model");
    expect(audienceOf(item())).toBe("model");
    expect(audienceOf(item({ audience: undefined }))).toBe("model");
  });

  it("returns a known value unchanged", () => {
    expect(audienceOf(item({ audience: "shared" }))).toBe("shared");
    expect(audienceOf(item({ audience: "model" }))).toBe("model");
  });

  it("treats an unknown value as model (older reader, newer writer)", () => {
    expect(audienceOf(corrupt('{"ownerModel":"zai/glm-5.4","audience":"everyone"}'))).toBe("model");
    expect(audienceOf(corrupt('{"ownerModel":"zai/glm-5.4","audience":true}'))).toBe("model");
  });
});

describe("isVisibleTo", () => {
  // The models in use for issue #51 — the acceptance list.
  const MODELS = [
    "zai/glm-5.3",
    "zai/glm-5.3-flash",
    "zai/glm-5.4",
    "cheapestinference/deepseek-v4.1-flash",
  ];

  it("a shared item is visible under every model, whatever model created it", () => {
    const shared = item({ ownerModel: "zai/glm-5.3", audience: "shared" });
    for (const key of MODELS) expect(isVisibleTo(shared, key)).toBe(true);
  });

  it("a shared item is visible even when no model is known", () => {
    expect(isVisibleTo(item({ audience: "shared" }), undefined)).toBe(true);
  });

  it("a model item is visible under its owner's key only", () => {
    const bound = item({ ownerModel: "zai/glm-5.3", audience: "model" });
    expect(isVisibleTo(bound, "zai/glm-5.3")).toBe(true);
    for (const key of MODELS.slice(1)) expect(isVisibleTo(bound, key)).toBe(false);
  });

  it("a model item is visible under nothing when no model is known", () => {
    expect(isVisibleTo(item({ audience: "model" }), undefined)).toBe(false);
  });

  it("an absent audience behaves exactly like model", () => {
    expect(isVisibleTo(item(), "zai/glm-5.4")).toBe(true);
    expect(isVisibleTo(item(), "zai/glm-5.3")).toBe(false);
    expect(isVisibleTo(item(), undefined)).toBe(false);
  });

  it("an orphan matches only the empty key (the digest's unknown-model convention)", () => {
    const orphan = item({ ownerModel: "" });
    expect(isVisibleTo(orphan, "")).toBe(true);
    expect(isVisibleTo(orphan, "zai/glm-5.4")).toBe(false);
    expect(isVisibleTo(orphan, undefined)).toBe(false);
  });

  it("crossModel:false treats every item as model-bound (the kill switch)", () => {
    const shared = item({ ownerModel: "zai/glm-5.4", audience: "shared" });
    expect(isVisibleTo(shared, "zai/glm-5.4", { crossModel: false })).toBe(true);
    expect(isVisibleTo(shared, "zai/glm-5.3", { crossModel: false })).toBe(false);
    expect(isVisibleTo(shared, undefined, { crossModel: false })).toBe(false);
    // Model items are unaffected by the switch.
    expect(isVisibleTo(item({ audience: "model" }), "zai/glm-5.4", { crossModel: false })).toBe(
      true,
    );
  });

  it("an explicit crossModel:true is the default behavior", () => {
    const shared = item({ audience: "shared" });
    expect(isVisibleTo(shared, "cheapestinference/deepseek-v4.1-flash", { crossModel: true })).toBe(
      isVisibleTo(shared, "cheapestinference/deepseek-v4.1-flash"),
    );
  });
});

describe("duplicateKey", () => {
  it("shared items form ONE pool across owners", () => {
    const a = duplicateKey(item({ ownerModel: "zai/glm-5.3", audience: "shared" }));
    const b = duplicateKey(item({ ownerModel: "zai/glm-5.4", audience: "shared" }));
    expect(a).toBe("shared");
    expect(a).toBe(b);
  });

  it("model items pool per owner, as before", () => {
    expect(duplicateKey(item({ ownerModel: "zai/glm-5.3", audience: "model" }))).toBe(
      "zai/glm-5.3",
    );
    expect(duplicateKey(item())).toBe("zai/glm-5.4"); // absent audience = model
  });

  it("a shared item and a model item of the same owner never pool", () => {
    // Merging them would silently change what OTHER models see.
    expect(duplicateKey(item({ audience: "shared" }))).not.toBe(duplicateKey(item()));
  });
});
