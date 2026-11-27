export const STATIC_ASSET_BLOCK_PATTERNS = [
  "*.png",
  "*.jpg",
  "*.jpeg",
  "*.gif",
  "*.webp",
  "*.avif",
  "*.bmp",
  "*.ico",
  "*.woff",
  "*.woff2",
  "*.ttf",
  "*.otf",
  "*.eot",
  "*.mp4",
  "*.webm",
  "*.mp3",
  "*.wav",
  "*.m4a",
  "*.ogg",
  "*.avi",
  "*.mov",
  "*.mkv",
] as const;

export async function enableStaticAssetBlocking(
  view: { cdp(method: string, params?: Record<string, unknown>): Promise<unknown> },
): Promise<void> {
  await view.cdp("Network.setBlockedURLs", {
    urls: [...STATIC_ASSET_BLOCK_PATTERNS],
  });
}
