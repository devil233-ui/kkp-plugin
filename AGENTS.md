# kkp-plugin维护说明

- 云崽会先匹配插件的`rule.reg`，匹配成功后才调用处理函数；修改命令参数格式时必须同步检查入口规则与函数内部解析逻辑。
- 修改后至少运行`npm test`、相关文件的`node --check`与`npx eslint`，并从`/root/Yunzai`动态导入`./plugins/kkp-plugin/index.js`确认入口能加载真实插件类。独立Node进程没有云崽注入的全局对象，加载前需提供最小`logger`和`segment`测试桩；否则会在入口日志处误报`logger is not defined`。
- `config/`是本机配置目录且已忽略，不应提交Token或机器专用地址。
- **Pixiv RefreshToken刷新（2026-10-26实测）**：`getToken/pixiv_login.js`三命令`login/exchange '<callback URL>'/verify`；PKCE状态文件`/tmp/pixiv_pkce_state.json`（0600，600秒TTL，exchange时校验code_challenge配对——code与verifier错配报918 invalid_request，token真失效报1508）。本机总控入口`pixiv_token.ps1 -Target server`（Windows侧D:\OneDrive\Portable\小工具\获取各平台ck、token脚本\获取Pixiv Token\）自动完成抓码→写入token.yaml→`pm2 restart yz`；`-Status`只读验证。
- **抓code必须在CDP Network层**：pixiv登录成功后302到`pixiv://account/login?code=...`深链，浏览器无法导航、tab URL不变、历史不记录——轮询tab URL或Edge历史永远抓不到；正确做法是CDP `Network.enable`监听`Network.requestWillBeSent`/`responseReceived`里的重定向链（本机脚本`pixiv_cdp_watch.py`，独立Edge profile `%TEMP%\pixiv-edge-cdp`，端口9222）。本机请求走socks5h://127.0.0.1:10808（oauth.secure.pixiv.net无代理直连会失败；`requests`需pysocks）。
- **刷新token不重启也能生效**：apps/pixivAuth.js热加载config/token.yaml；但`pm2 restart yz`最干净（`pixiv_token.ps1`已自动重启）。

## p站ck 指令（apps/PixivTokenCmd.js）

Yunzai 的 `#` 前缀可省略，对外文案与文档一律不带 `#`，避免误以为强制。

| 指令 | 权限 | 作用 |
|---|---|---|
| `p站ck` | master | 实测刷新当前 RefreshToken，回 ALIVE/DEAD |
| `p站ck刷新` | master | 生成登录链接发群，登记 10 分钟刷新会话 |
| `p站码 <回跳链接>` | master | 用回跳链接里的 code 换新 token 并写入 config/token.yaml（热加载，无需重启） |

- 底层全部走 `getToken/pixiv_login.js`（login/exchange/verify），不在群里暴露账号名与 token（sanitize 抹除）。
- Windows 用户本机刷新走 `getToken/refresh.js` 统一入口（独立 Edge CDP 9223 + Network 层抓 pixiv:// 深链）；服务器直接用上面三条指令。
- 报错文案见 apps/pixivAuth.js：token 失效提示已改指 p站ck刷新 指令。

## 搜画师 指令（apps/PixivUserSearch.js）

Yunzai 的 `#` 前缀可省略，对外文案与文档一律不带 `#`。

| 指令 | 参数 | 作用 |
|---|---|---|
| `搜画师 <名字>` | 名字可带空格，命令与参数之间空格可选 | 按名字搜索 pixiv 画师，出合并转发出图 |
| `搜画师 <名字> 第N页` | N 从 1 起 | 翻页，每页 10 位 |

- 接口：`https://app-api.pixiv.net/v1/search/user`，鉴权复用 `pixivAuth.js` 的 `getAppApiHeaders()`（Bearer + App 头）。
- **`offset` 支持 10 步长且精确生效**，但**单次固定返回最多 30 条**——`size` 参数被服务端忽略，别指望它限数；代码里取回后 `.slice(0, 10)`。
- 返回结构：`user_previews[].user`（id/name/account/profile_image_urls.medium）+ `user_previews[].illusts[]`（**图片在 `image_urls` 对象里，不是 `url` 字段**——写成 `illust.url` 会拿到 undefined，`new URL(undefined)` 直接抛 Invalid URL，2026-12 踩过）。
- 头像 host 是 `i.pximg.net`（user-profile 路径也在该域下），作品图同样是 `i.pximg.net`；反代按**主域整体替换** `pximg.net`（不能像 tag.js 那样只换 `i.pximg.net`）。
- 出图：每位画师一个转发节点 = 头像 + 3 张代表作缩略图（`square_medium`），并在头部直接给出「来3张<ID>作品」提示，衔接 `PixivArtistWorksFetcher`。
- 下载走**固定并发池**（`DOWNLOAD_CONCURRENCY=5`，`mapLimit`）：10 位画师共 40 张图，实测下载约 1 秒；串行会拖到 80 秒。伊涅芙 2GB 内存，不要放大并发。
- 首次调用若进程内无 accessToken 缓存，会先向 `oauth.secure.pixiv.net` 取新 token（海外服务器约十几秒），之后 1 小时内走缓存。
- 403 时报「token 可能失效了，发 p站ck 查一下」，与 `p站ck` 指令联动。



## Ugoira 本地渲染服务（ugoira_server.mjs + pm2 `ugoira-local`）

- 2026-10-28 起 ugoira→GIF 渲染在**伊涅芙本地**跑（迷迷 3008 隧道服务已停用并 disable，`kkp-ugoira-tunnel.service` 保留仅作回滚备份；迷迷侧 flask 服务本身还在，只是出口对 pixiv 卡死）。
- 服务：`pm2 start ugoira_server.mjs --name ugoira-local`，监听 127.0.0.1:3008，API 契约与原迷迷服务一致（POST /ugoira {pid, access_token} → {status:"success", data:<base64gif>}），config.yaml 的 ugoira_api 无需改。
- 管线：app-api meta（需 Bearer access_token）→ 拉 zip → unzip → ffmpeg concat（pixiv 帧表不均匀帧率）→ palettegen/paletteuse。
- **不做体积控制**（用户明确要求）：固定 540px 全帧率单次渲染，行为与原迷迷服务一致；超过 max_image_size_mb（默认 20MiB）时插件自己会转成文件发送（pixelBombs 逻辑），服务端不要替插件做降级决策。
- 实测：151103718 15.5MB；151354170（R-18）26.2s 22.9MB。
- 内存敏感：渲染串行（MAX_CONCURRENT=1），ffmpeg palettegen 峰值约 300MB；伊涅芙 2GB 低内存，不要并行起多个渲染。
- 工作目录用 mkdtemp（os.tmpdir()），进程退出自动清理，无残留帧文件。
