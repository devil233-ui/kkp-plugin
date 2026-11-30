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
| `搜画师 <名字>` | 命令与参数之间空格可选 | 按名字搜画师，列出整页名单（最多 30 位） |
| `搜画师 <名字> 第N页` | N 可用阿拉伯数字或中文数字（`第1页`/`第一页`/`第十页`） | 翻页，每页 30 位 |
| 直接回复序号（1–30） | 仅在名单 120 秒有效期内 | 出该画师的头像 + 9 张作品 |
| `搜画师取消` | — | 放弃当前待选名单 |

- **交互是「先列表、后选人」**：搜索只返回文字名单（`序号、名字（@account）　ID：xxx`），不刷图；用户回序号后才出那一位的图。只有搜索结果恰好 1 位时才跳过列表直接出图。
- **每页就是接口的整页 30 条，不做截断**。`offset = (page-1)*30`，`size` 参数被服务端忽略。
- **待选名单必须放模块级**（`const pendingPicks = new Map()`），因为 Yunzai 每条消息都会 `Object.assign(new i.class(e), { e })` 重新实例化插件类，实例字段活不过一条消息。key 用 `groupId:userId`（私聊 `private:userId`），TTL 120 秒。
- 裸数字规则 `^\s*(\d{1,2})\s*$` 必须在**没有待选名单时 `return false`**，否则会抢走别的插件的数字指令（实测空会话下回 `3` 已正确落到 San-plugin 表情功能）。
- 接口：`https://app-api.pixiv.net/v1/search/user`（搜人）与 `https://app-api.pixiv.net/v1/user/illusts?user_id=&type=illust&filter=for_ios`（取作品），鉴权复用 `pixivAuth.js` 的 `getAppApiHeaders()`。
- 返回结构：`user_previews[].user`（id/name/account/profile_image_urls.medium）；作品图在 `illust.image_urls.medium|square_medium|small`，**不是 `illust.url`**——写成 `illust.url` 会拿到 undefined，`new URL(undefined)` 直接抛 Invalid URL（2026-12 踩过）。
- 头像与作品图都在 `i.pximg.net` 主域下，反代必须按**主域整体替换** `pximg.net`（只换 `i.pximg.net` 换不掉 user-profile 子域）。
- 反代池实测（2026-12）：`i.pixiv.re` 71ms / `i.pixiv.nl` 103ms / `i.pixiv.cat` 776ms 可用；`pixiv.manbomanbo.asia` **已 ENOTFOUND，已从 `config/api.js` 的 `proxyPool` 移除**，`apps/tag.js` 的兜底也改指 `i.pixiv.re`。
- 下载走**固定并发池**（`DOWNLOAD_CONCURRENCY=5`，`mapLimit`）。伊涅芙 2GB 内存，不要放大并发。
- 首次调用若进程内无 accessToken 缓存，会先向 `oauth.secure.pixiv.net` 取 token（海外服务器约十几秒），之后 1 小时内走缓存。
- 403 时报「token 可能失效了，发 p站ck 查一下」，与 `p站ck` 指令联动。
- 转发节点署名用 `e.sender?.card || e.sender?.nickname`，不要用 `e.user_id`（会显示成一串 QQ 号）。
- `account` 是 pixiv 的**用户账号名**（`pixiv.net/users/xxx` 页面上 `@` 那个 ID），不是显示名。没设过自定义 ID 的账号会被 pixiv 自动分配 `user_xxxxxxx` 这类占位值，**用 `formatHandle()` 过滤掉不展示**；只有真实 handle（如 `yoneyamai`、`lamlamlamlamlam`）才加括号。



## Ugoira 本地渲染服务（ugoira_server.mjs + pm2 `ugoira-local`）

- 2026-10-28 起 ugoira→GIF 渲染在**伊涅芙本地**跑（迷迷 3008 隧道服务已停用并 disable，`kkp-ugoira-tunnel.service` 保留仅作回滚备份；迷迷侧 flask 服务本身还在，只是出口对 pixiv 卡死）。
- 服务：`pm2 start ugoira_server.mjs --name ugoira-local`，监听 127.0.0.1:3008，API 契约与原迷迷服务一致（POST /ugoira {pid, access_token} → {status:"success", data:<base64gif>}），config.yaml 的 ugoira_api 无需改。
- 管线：app-api meta（需 Bearer access_token）→ 拉 zip → unzip → ffmpeg concat（pixiv 帧表不均匀帧率）→ palettegen/paletteuse。
- **不做体积控制**（用户明确要求）：固定 540px 全帧率单次渲染，行为与原迷迷服务一致；超过 max_image_size_mb（默认 20MiB）时插件自己会转成文件发送（pixelBombs 逻辑），服务端不要替插件做降级决策。
- 实测：151103718 15.5MB；151354170（R-18）26.2s 22.9MB。
- 内存敏感：渲染串行（MAX_CONCURRENT=1），ffmpeg palettegen 峰值约 300MB；伊涅芙 2GB 低内存，不要并行起多个渲染。
- 工作目录用 mkdtemp（os.tmpdir()），进程退出自动清理，无残留帧文件。
