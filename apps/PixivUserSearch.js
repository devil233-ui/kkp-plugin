import plugin from "../../../lib/plugins/plugin.js";
import axios from "axios";
import fs from "fs";
import YAML from "yaml";
import { getAppApiHeaders } from "./pixivAuth.js";

const SEARCH_API = "https://app-api.pixiv.net/v1/search/user";
const PAGE_SIZE = 10;          // 每页展示 10 位画师
const API_BATCH = 30;          // search/user 单次固定返回最多 30 条，offset 支持 10 步长
const PREVIEW_ILLUSTS = 3;     // 每位画师展示 3 张代表作
const IMG_DOWNLOAD_TIMEOUT = 10000;
const DOWNLOAD_CONCURRENCY = 5; // 伊涅芙 2GB 低内存，并发压到 5，别放大
// 实测（2026-12 伊涅芙）：i.pixiv.re 71ms / i.pixiv.nl 103ms / i.pixiv.cat 776ms 均可用；
// pixiv.manbomanbo.asia 已 ENOTFOUND（tag.js 的旧池仍把它排第一），这里按实测速度排序，死域留作末位兜底
const PROXY_DOMAINS = [
    "i.pixiv.re",
    "i.pixiv.nl",
    "i.pixiv.cat",
    "pixiv.manbomanbo.asia"
];

export class PixivUserSearch extends plugin {
    constructor() {
        super({
            name: "p站搜画师",
            dsc: "按画师名字搜索pixiv画师",
            event: "message",
            priority: 500,
            rule: [
                { reg: "^#?搜画师\\s*(.+?)\\s*(?:第(\\d+)页)?$", fnc: "processUserSearch" }
            ]
        });
    }

    getConfig() {
        const path = "./plugins/kkp-plugin/config/config.yaml";
        if (!fs.existsSync(path)) return { "recall": false, "time": 60000 };
        return YAML.parse(fs.readFileSync(path, "utf8")) || {};
    }

    async fetchUserSearchResults(word, page) {
        const headers = await getAppApiHeaders();
        const response = await axios.get(SEARCH_API, {
            headers,
            timeout: 10000,
            params: {
                word,
                filter: "for_ios",
                offset: (page - 1) * PAGE_SIZE
            }
        });
        return (response.data?.user_previews || []).slice(0, PAGE_SIZE);
    }

    // pximg 系列域名统一按主域替换，头像走 user-profile 子域，作品图走 i.pximg.net
    buildUrlCandidates(url) {
        if (!url) return [];
        const candidates = [];
        for (const domain of PROXY_DOMAINS) {
            candidates.push(url.replace(/(?:[\w-]+\.)*pximg\.net/, domain));
        }
        candidates.push(url);
        return candidates;
    }

    async downloadFirstOk(urls) {
        for (const rawUrl of urls) {
            if (!rawUrl) continue;
            try {
                const res = await axios.get(rawUrl, {
                    responseType: "arraybuffer",
                    timeout: IMG_DOWNLOAD_TIMEOUT,
                    headers: { Referer: "https://app-api.pixiv.net/" }
                });
                if (res.data?.length > 0) return res.data;
            } catch (err) {
                // 换下一个反代继续
            }
        }
        return null;
    }

    buildUserNode(e, item, index, page) {
        const { id, name, account, profile_image_urls } = item.user;
        const lines = [
            `${(page - 1) * PAGE_SIZE + index + 1}、${name}${account ? `（@${account}）` : ""}\n`,
            `画师ID：${id}\n`,
            `看作品发：来3张${id}作品\n`
        ];
        return {
            userId: id,
            header: lines,
            avatarUrl: profile_image_urls?.medium
        };
    }

    // 固定并发上限的任务池，避免 40 张图串行拖到 80 秒
    async mapLimit(items, limit, worker) {
        const results = new Array(items.length);
        let cursor = 0;
        const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (true) {
                const index = cursor++;
                if (index >= items.length) return;
                results[index] = await worker(items[index], index);
            }
        });
        await Promise.all(runners);
        return results;
    }

    async processUserSearch(e) {
        const match = e.msg.match(/^#?搜画师\s*(.+?)\s*(?:第(\d+)页)?$/);
        if (!match) return;

        const word = match[1].trim();
        const page = Math.max(1, parseInt(match[2] || "1", 10));

        try {
            let previews;
            try {
                previews = await this.fetchUserSearchResults(word, page);
            } catch (err) {
                const msg = err.response?.status === 403
                    ? "Pixiv 拒绝访问，token 可能失效了，发 p站ck 查一下"
                    : `搜索请求失败：${err.message}`;
                await e.reply(msg);
                return;
            }

            if (!previews || previews.length === 0) {
                await e.reply(page > 1 ? `「${word}」没有第${page}页了。` : `没找到叫「${word}」的画师。`);
                return;
            }

            await e.reply(`找到 ${previews.length} 位画师，正在取图（约 15 秒）...`);

            // 先把所有待下载的图摊平，再按并发池一次抓完，最后拼装
            const tasks = [];
            previews.forEach((item, userIndex) => {
                tasks.push({
                    userIndex,
                    kind: "avatar",
                    url: item.user.profile_image_urls?.medium
                });
                for (const illust of (item.illusts || []).slice(0, PREVIEW_ILLUSTS)) {
                    tasks.push({
                        userIndex,
                        kind: "illust",
                        illustId: illust.id,
                        url: illust.image_urls?.square_medium
                            || illust.image_urls?.medium
                            || illust.image_urls?.small
                    });
                }
            });

            const buffers = await this.mapLimit(tasks, DOWNLOAD_CONCURRENCY, (task) =>
                this.downloadFirstOk(this.buildUrlCandidates(task.url))
            );

            const byUser = new Map();
            tasks.forEach((task, index) => {
                if (!byUser.has(task.userIndex)) byUser.set(task.userIndex, []);
                byUser.get(task.userIndex).push({ task, buffer: buffers[index] });
            });

            const forwardNodes = previews.map((item, index) => {
                const { header } = this.buildUserNode(e, item, index, page);
                const segments = [ ...header ];
                for (const { task, buffer } of (byUser.get(index) || [])) {
                    if (buffer) {
                        segments.push(segment.image(buffer));
                        if (task.kind === "avatar") segments.push("\n");
                    } else if (task.kind === "illust") {
                        segments.push(`[代表作 ${task.illustId} 加载失败]`);
                    }
                }
                return {
                    user_id: e.user_id,
                    nickname: e.user_id.toString(),
                    message: segments
                };
            });

            const forwardMsg = await (e.isGroup
                ? e.group.makeForwardMsg(forwardNodes)
                : e.friend.makeForwardMsg(forwardNodes));
            await e.reply(forwardMsg);
        } catch (error) {
            logger.error(`[kkp-plugin] 搜画师失败：${error.message}`);
            await e.reply(`发生错误：${error.message}`);
        }
    }
}
