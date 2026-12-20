# viewview

用 `Bun.Webview` 方法实现的抓取页面的妙妙小玩具，绿皮科技，似乎不太稳定

程序会首先用 `cheerio` 和 `sanitize-html` 解析并清洗 HTML，然后尝试用 `@mizchi/readability` 将正文转换成人类可读的 Markdown 格式，如果失败了会用 `turndown` 再尝试一次转换，最后组成一个包含 frontmatter 元数据的 Markdown 文档返回。

此外，程序套壳了一个 `Hono` HTTP 服务端，通过 `.env` 配置鉴权和允许的 HTTP 方法，默认只允许 POST 请求。

可选的类似 Jina Reader 的 GET 请求接口：

```
GET http://localhost:9233/https://www.google.com
```

和通用的 POST 请求接口（可配置鉴权）：

```
curl -X POST http://localhost:9233/read \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-magic-auth-token" \
  -d '{"url":"https://www.gengyue.site"}'
```

本地开发运行 `bun run dev`：Bun 会自动查找已安装的 Chrome、Chromium、Edge 或 Brave，并使用独立临时 profile 启动无头浏览器，无需手动启动浏览器或开放 CDP 端口。可通过 `BUN_CHROME_PATH` 指定浏览器可执行文件，使用 `DEV_PORT` 更改开发服务端口（默认 `9233`）。浏览器在首次抓取时启动。

其他启动方式保持原有行为：需要在服务端安装 chromium、chrome 或者 edge，并在 `127.0.0.1:9222` 暴露 CDP 调试端口。检测到挑战页后会立即提取当前页面，不等待验证，也不自动处理验证码；结果标记 `partial: true` 和 `reason: challenge`，不会写入缓存。检测异常时会尝试通过 CDP DOM 兜底。原有 `challenge_timeout` 参数暂时保留用于兼容，但不会延长已检测到的挑战页等待时间。

默认启用内置站点兼容性 UA profile（包含微信与 Bilibili）；设置 `ENABLE_UA_OVERRIDE=false` 可关闭。微信 profile 同时调整语言、Client Hints 和移动视口，不只是替换 UA 字符串。如需进一步提速并节省带宽，可设置 `BLOCK_STATIC_ASSETS=true` 在 CDP 网络层拦截图片、字体和音视频等非文本资源。

`POST /read` 支持在 JSON Body 或查询参数中传递 `navigate_timeout`、`max_wait`、`stable_window`、`stable_threshold`、`request_timeout` 和 `challenge_timeout`（Body 优先）。

默认请求预算为 480 秒，从请求开始计时，可通过 `request_timeout` 调整。URL 校验和等待同一抓取任务也受预算限制。导航超时时会尽量保留页面并提取已有内容；未能完成的结果标记 `partial: true`。超大页面会限制正文长度并标为部分结果。若超时时没有可用快照，接口返回说明抓取未完成的 Markdown，并附带 `X-Read-Partial: true`；这不代表成功取得了正文。网络断开、客户端取消或代理自行超时仍可能导致无法返回。

`[read]` 日志中的 `phasesMs` 记录校验、浏览器初始化、导航、挑战检测、网络等待、内容稳定检查、快照和解析耗时，同时记录 `challengeFallback` 和 `snapshotMode` 便于定位慢请求或兜底抓取；该日志中的 URL 不包含查询参数。

默认先通过 HTTP 请求 `Accept: text/markdown`；只有目标明确返回成功的 UTF-8 Markdown 时才直接使用，否则回退浏览器。直取最多等待 7 秒（同时受总请求预算限制）、最多跟随 3 次重定向，响应最多 2 MiB。每次重定向均重新验证公网地址并固定实际连接的 IP；依然建议对服务进程和浏览器配置网络出口限制。响应头 `X-Read-Source: markdown` 或 `browser` 表示本次使用的路径（缓存命中可能不提供该头）。直取结果目前不进入缓存。带 hash 路由、内置浏览器 profile 的站点默认使用浏览器；请求头 `X-Read-Engine: browser` 可强制使用浏览器。强制刷新时直取会向来源发送 `Cache-Control: no-cache`。

## 缓存

抓取结果默认保存在当前进程的内存中，最长 60 秒，最多 200 条、约 16 MiB，单条最多约 512 KiB；超出容量时按最近最少使用淘汰。可通过 `CACHE_TTL_MS`、`CACHE_MAX_ENTRIES`、`CACHE_MAX_BYTES` 和 `CACHE_MAX_ENTRY_BYTES` 调整，`CACHE_TTL_MS=0` 关闭缓存。重启后缓存清空，多进程或多实例之间不共享。同时对并发到达的相同可缓存请求做 in-flight 合并（Singleflight），仅在确认结果可安全缓存时复用，避免重复占用浏览器槽位。

响应头 `X-Cache: HIT` 表示命中，`MISS` 表示未命中，`BYPASS` 表示跳过读取。请求头 `X-No-Cache: true` 或 `Cache-Control: no-cache` 会清除对应的旧缓存并重新抓取，同时绕过浏览器的网络缓存和 Service Worker；成功且符合缓存条件时可重新写入。`Cache-Control: no-store` 则既不读取也不写入。返回给调用方的结果使用 `Cache-Control: no-store`，防止其他代理缓存。

缓存键包含完整目标 URL、抓取参数及公开/鉴权范围；验证、鉴权和 URL 安全检查不会被缓存跳过。只有确认主页面成功且完整的结果才考虑缓存：挑战、重定向、Cookie、认证信息、Web Storage/IndexedDB、来源或子资源声明禁止缓存、无法确认主页面响应信息等情况会跳过缓存。该检查不能识别所有个性化内容；如果浏览器使用了个人登录状态，建议关闭缓存。来源允许缓存的响应若带 `max-age` 或 `s-maxage`，缓存时间不会超过剩余有效期。

运行测试：`bun test`。测试文件位于 `tests/`。

效果类似：

![Demo](/assets/demo.png)

演示地址：https://viewview.gy.run
