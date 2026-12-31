// /harness serve (0.30.0) — the viewer page (src/viewer-page.ts): the strict
// CSP (header and meta), the escaped JSON meta, the static filter options, and
// the posture of the inline script, which vitest can only parse and read.

import { describe, expect, it } from "vitest";
import { KIND_LABEL, KIND_ORDER } from "../src/types.js";
import { VIEWER_CSP, VIEWER_CSP_META, escapeHtml } from "../src/viewer.js";
import { VIEWER_SCRIPT, VIEWER_STYLE, renderViewerPage } from "../src/viewer-page.js";

describe("the viewer page", () => {
  const meta = {
    slug: `app"><script>alert(1)</script>`,
    startedAt: "2026-12-30T15:41:00.000Z",
    includeInactive: false,
    includeEvidence: true,
    durable: false,
    crossModelEnabled: true,
    maxContentChars: 8000,
  };
  const html = renderViewerPage(meta);
  const metaJson = /<script id="harness-meta" type="application\/json">([\s\S]*?)<\/script>/.exec(
    html,
  )?.[1];

  it("sends the strict CSP and repeats it as a meta", () => {
    expect(VIEWER_CSP).toContain("default-src 'none'");
    expect(VIEWER_CSP).toContain("script-src 'unsafe-inline'");
    expect(VIEWER_CSP).toContain("style-src 'unsafe-inline'");
    expect(VIEWER_CSP).toContain("connect-src 'self'");
    expect(VIEWER_CSP).toContain("frame-ancestors 'none'");
    expect(VIEWER_CSP).not.toContain("unsafe-eval");
    expect(VIEWER_CSP).not.toContain("http");
    // The meta carries the same policy minus the header-only directive.
    expect(VIEWER_CSP_META).toBe(VIEWER_CSP.replace("; frame-ancestors 'none'", ""));
    expect(VIEWER_CSP_META).not.toContain("frame-ancestors");
    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${VIEWER_CSP_META}">`,
    );
  });

  it("embeds the meta as JSON that cannot close its tag, and escapes the slug", () => {
    expect(metaJson).toBeDefined();
    expect(metaJson).not.toContain("<");
    expect(JSON.parse(metaJson ?? "null")).toEqual(meta);
    expect(html).toContain(`<span id="slug">${escapeHtml(meta.slug)}</span>`);
    expect(html).not.toContain("<script>alert(1)");
  });

  it("has exactly two script elements: the JSON meta and the inline script", () => {
    expect(html.match(/<script/g)).toHaveLength(2);
    expect(html.match(/<\/script>/g)).toHaveLength(2);
    expect(html).toContain(`<script>${VIEWER_SCRIPT}</script>`);
    expect(html).toContain(`<style>${VIEWER_STYLE}</style>`);
  });

  it("loads nothing from the network and leaks no referrer", () => {
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    expect(html).not.toContain("src=");
    expect(html).not.toContain("@import");
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
  });

  it("ships an inline script that parses and never evaluates markup or code", () => {
    expect(() => new Function(VIEWER_SCRIPT)).not.toThrow();
    expect(VIEWER_SCRIPT.startsWith('"use strict";')).toBe(true);
    for (const forbidden of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "eval(",
      "Function(",
      "`",
      "${",
    ]) {
      expect(VIEWER_SCRIPT).not.toContain(forbidden);
    }
    expect(VIEWER_SCRIPT).toContain('fetch("/api/items"');
    expect(VIEWER_SCRIPT).toContain('fetch("/api/action"');
    expect(VIEWER_SCRIPT).toContain('"Content-Type": "application/json"');
  });

  it("offers every kind and audience as filter options, from the one lists", () => {
    for (const kind of KIND_ORDER) {
      expect(html).toContain(`<option value="${kind}">${KIND_LABEL[kind].toLowerCase()}</option>`);
    }
    expect(html).toContain('<option value="shared">shared</option>');
    expect(html).toContain('<option value="model">model</option>');
  });
});
