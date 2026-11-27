import { describe, expect, test } from "bun:test";
import {
  capturePageSnapshot,
  extractSnapshotFromHTML,
  type PageSnapshot,
} from "../src/lib/snapshot";

const SAMPLE_HTML = `<!DOCTYPE html>
<html>
  <head>
    <title>Fallback Article Title</title>
    <meta name="description" content="Fallback summary" />
    <meta property="og:site_name" content="Example Site" />
    <meta property="og:type" content="article" />
    <meta name="author" content="Alice" />
    <meta property="article:author" content="Bob" />
    <link rel="canonical" href="/canonical-path" />
    <style>body { color: red; }</style>
  </head>
  <body>
    <main>
      <h1>Main Heading</h1>
      <p>Hello from CDP DOM fallback.</p>
    </main>
    <script>console.log("hidden");</script>
  </body>
</html>`;

describe("page snapshot and CDP DOM fallback", () => {
  test("extracts metadata and sanitized text from raw HTML", () => {
    const snapshot = extractSnapshotFromHTML(
      SAMPLE_HTML,
      "https://example.com/posts/1",
    );

    expect(snapshot.title).toBe("Fallback Article Title");
    expect(snapshot.description).toBe("Fallback summary");
    expect(snapshot.pageMeta.siteName).toBe("Example Site");
    expect(snapshot.pageMeta.pageType).toBe("article");
    expect(snapshot.pageMeta.canonicalUrl).toBe(
      "https://example.com/canonical-path",
    );
    expect(snapshot.authors).toEqual(["Alice", "Bob"]);
    expect(snapshot.text).toContain("Hello from CDP DOM fallback.");
    expect(snapshot.text).not.toContain("console.log");
    expect(snapshot.text).not.toContain("color: red");
    expect(snapshot.hasWebStorage).toBe(true);
  });

  test("returns evaluate snapshot when evaluate succeeds", async () => {
    const expected: PageSnapshot = {
      title: "Direct Snapshot",
      description: "Desc",
      pageMeta: {
        siteName: "",
        pageType: "",
        publishedTime: "",
        modifiedTime: "",
        keywords: "",
        section: "",
        canonicalUrl: "",
      },
      authors: [],
      html: "<html><body>Direct</body></html>",
      text: "Direct",
      actualURL: "https://example.com/",
      hasWebStorage: false,
    };

    let cdpCalls = 0;
    const view = {
      async evaluate<T>() {
        return expected as T;
      },
      async cdp() {
        cdpCalls++;
        return {};
      },
    };

    const result = await capturePageSnapshot(view, {
      fallbackURL: "https://example.com/",
      deadlineAt: Date.now() + 5_000,
    });

    expect(result).toEqual({ snapshot: expected, mode: "evaluate" });
    expect(cdpCalls).toBe(0);
  });

  test("falls back to CDP DOM.getOuterHTML when evaluate rejects", async () => {
    const cdpMethods: string[] = [];
    const view = {
      url: "https://example.com/fallback",
      async evaluate<T>(): Promise<T> {
        throw new Error("Execution context was destroyed");
      },
      async cdp(method: string, params?: Record<string, unknown>) {
        cdpMethods.push(method);
        if (method === "DOM.getDocument") {
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              documentURL: "https://example.com/posts/1",
              children: [{ nodeId: 2, nodeType: 1 }],
            },
          };
        }
        if (method === "DOM.getOuterHTML") {
          expect(params).toEqual({ nodeId: 2 });
          return { outerHTML: SAMPLE_HTML };
        }
        throw new Error(`Unexpected CDP call: ${method}`);
      },
    };

    const result = await capturePageSnapshot(view, {
      fallbackURL: "https://example.com/fallback",
      deadlineAt: Date.now() + 5_000,
    });

    expect(result.mode).toBe("cdp-dom");
    expect(cdpMethods).toEqual(["DOM.getDocument", "DOM.getOuterHTML"]);
    expect(result.snapshot.title).toBe("Fallback Article Title");
    expect(result.snapshot.actualURL).toBe("https://example.com/posts/1");
    expect(result.snapshot.hasWebStorage).toBe(true);
  });

  test("skips evaluate and uses CDP DOM directly when skipEvaluate is true", async () => {
    let evaluateCalls = 0;
    const view = {
      async evaluate<T>(): Promise<T> {
        evaluateCalls++;
        throw new Error("Should not be called");
      },
      async cdp(method: string) {
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 10, nodeType: 9 } };
        }
        if (method === "DOM.getOuterHTML") {
          return { outerHTML: "<html><body><h1>Skipped Eval</h1></body></html>" };
        }
        return {};
      },
    };

    const result = await capturePageSnapshot(view, {
      fallbackURL: "https://example.com/skipped",
      deadlineAt: Date.now() + 5_000,
      skipEvaluate: true,
    });

    expect(evaluateCalls).toBe(0);
    expect(result.mode).toBe("cdp-dom");
    expect(result.snapshot.title).toBe("Skipped Eval");
    expect(result.snapshot.actualURL).toBe("https://example.com/skipped");
  });

  test("falls back to CDP DOM when evaluate hangs past timeout", async () => {
    const view = {
      evaluate<T>(): Promise<T> {
        return new Promise<T>(() => {});
      },
      async cdp(method: string) {
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 3, nodeType: 9 } };
        }
        if (method === "DOM.getOuterHTML") {
          return { outerHTML: "<html><body><p>Recovered after hang</p></body></html>" };
        }
        return {};
      },
    };

    const result = await capturePageSnapshot(view, {
      fallbackURL: "https://example.com/hung",
      deadlineAt: Date.now() + 3_000,
      evaluateTimeoutMs: 40,
      cdpTimeoutMs: 1_000,
    });

    expect(result.mode).toBe("cdp-dom");
    expect(result.snapshot.text).toBe("Recovered after hang");
  });

  test("throws when both evaluate and CDP DOM fail", async () => {
    const view = {
      async evaluate<T>(): Promise<T> {
        throw new Error("eval failed");
      },
      async cdp() {
        throw new Error("cdp failed");
      },
    };

    await expect(
      capturePageSnapshot(view, {
        fallbackURL: "https://example.com/fail",
        deadlineAt: Date.now() + 5_000,
      }),
    ).rejects.toThrow("eval failed");
  });
});
