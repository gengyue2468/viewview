const DEBUG_URL_CACHE_TTL_MS = 30_000;

let cachedDebuggingURL: { url: string; expiresAt: number } | null = null;

function invalidateBrowserBackendCache() {
  cachedDebuggingURL = null;
}

async function getBrowserDebuggingURL(): Promise<string> {
  if (cachedDebuggingURL && cachedDebuggingURL.expiresAt > Date.now()) {
    return cachedDebuggingURL.url;
  }

  try {
    const response = await fetch("http://127.0.0.1:9222/json/version", {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const data = (await response.json()) as {
      webSocketDebuggerUrl?: unknown;
    };
    if (typeof data.webSocketDebuggerUrl !== "string") {
      throw new Error("webSocketDebuggerUrl is missing");
    }

    cachedDebuggingURL = {
      url: data.webSocketDebuggerUrl,
      expiresAt: Date.now() + DEBUG_URL_CACHE_TTL_MS,
    };
    return data.webSocketDebuggerUrl;
  } catch (error) {
    cachedDebuggingURL = null;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to get browser debugging URL: ${message}`);
    throw new Error("Failed to get browser debugging URL");
  }
}

async function getBrowserBackend(development: boolean): Promise<Bun.WebView.Backend> {
  if (development) {
    // Force Bun to spawn a browser with its own temporary profile instead of
    // auto-connecting to a user's existing browser.
    return { type: "chrome", url: false };
  }

  return { type: "chrome", url: await getBrowserDebuggingURL() };
}

export { getBrowserBackend, invalidateBrowserBackendCache };
