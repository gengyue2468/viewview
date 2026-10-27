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

其他启动方式保持原有行为：需要在服务端安装 chromium、chrome 或者 edge，并在 `127.0.0.1:9222` 暴露 CDP 调试端口。挑战页会在同一个浏览器会话中等待最多 300 秒，验证自然完成后再提取页面；不会自动处理需要交互的验证码。

默认启用内置站点兼容性 UA profile；设置 `ENABLE_UA_OVERRIDE=false` 可关闭。微信 profile 同时调整语言、Client Hints 和移动视口，不只是替换 UA 字符串。

`[read]` 日志中的 `phasesMs` 记录校验、浏览器初始化、导航、挑战检测、网络等待、内容稳定检查、快照和解析耗时，便于定位慢请求；该日志中的 URL 不包含查询参数。

## 缓存

抓取结果默认保存在当前进程的内存中，最长 60 秒，最多 200 条、约 16 MiB，单条最多约 512 KiB；超出容量时按最近最少使用淘汰。可通过 `CACHE_TTL_MS`、`CACHE_MAX_ENTRIES`、`CACHE_MAX_BYTES` 和 `CACHE_MAX_ENTRY_BYTES` 调整，`CACHE_TTL_MS=0` 关闭缓存。重启后缓存清空，多进程或多实例之间不共享。

响应头 `X-Cache: HIT` 表示命中，`MISS` 表示未命中，`BYPASS` 表示跳过读取。请求头 `X-No-Cache: true` 或 `Cache-Control: no-cache` 会清除对应的旧缓存并重新抓取，同时绕过浏览器的网络缓存和 Service Worker；成功且符合缓存条件时可重新写入。`Cache-Control: no-store` 则既不读取也不写入。返回给调用方的结果使用 `Cache-Control: no-store`，防止其他代理缓存。

缓存键包含完整目标 URL、抓取参数及公开/鉴权范围；验证、鉴权和 URL 安全检查不会被缓存跳过。只有确认主页面成功且完整的结果才考虑缓存：挑战、重定向、Cookie、认证信息、Web Storage/IndexedDB、来源或子资源声明禁止缓存、无法确认主页面响应信息等情况会跳过缓存。该检查不能识别所有个性化内容；如果浏览器使用了个人登录状态，建议关闭缓存。来源允许缓存的响应若带 `max-age` 或 `s-maxage`，缓存时间不会超过剩余有效期。

运行测试：`bun test`。测试文件位于 `tests/`。

效果类似：

![Demo](/assets/demo.png)

演示地址：https://viewview.gy.run
