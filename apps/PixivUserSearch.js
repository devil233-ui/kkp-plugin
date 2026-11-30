import plugin from "../../../lib/plugins/plugin.js";
import axios from "axios";
import fs from "fs";
import YAML from "yaml";
import { getAppApiHeaders } from "./pixivAuth.js";

const SEARCH_API = "https://app-api.pixiv.net/v1/search/user";
const USER_ILLUSTS_API = "https://app-api.pixiv.net/v1/user/illusts";
const PAGE_SIZE = 30;          // search/user 单页固定最多 30 条，offset 支持 10 步长
const ARTIST_WORKS = 9;        // 选定画师后展示的作品数
const IMG_DOWNLOAD_TIMEOUT = 10000;
const DOWNLOAD_CONCURRENCY = 5;
const PICK_TTL_MS = 120000;    // 列表发出后多久内可以回复序号

// 实测（2026-12 伊涅芙）：i.pixiv.re 71ms / i.pixiv.nl 103ms / i.pixiv.cat 776ms；
// pixiv.manbomanbo.asia 已 ENOTFOUND，不再使用
const PROXY_DOMAINS = [ "i.pixiv.re", "i.pixiv.nl", "i.pixiv.cat" ];

const CN_DIGITS = { 零: 0, 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

// 插件类每条消息都会重新实例化（loader 里 Object.assign(new i.class(e), { e })），
// 所以待选名单必须放模块级，不能挂在实例上
const pendingPicks = new Map();

function parsePageNumber(raw) {
    if (!raw) return 1;
    const text = String(raw).trim();
    if (/^\d+$/.test(text)) return parseInt(text, 10);
    if (!text) return 1;
    if (text === "十") return 10;
    if (text.startsWith("十")) return 10 + (CN_DIGITS[ text[1] ] ?? 0);
    if (text.includes("十")) {
        const [ tens, ones ] = text.split("十");
        return (CN_DIGITS[ tens ] ?? 1) * 10 + (CN_DIGITS[ ones ] ?? 0);
    }
    return CN_DIGITS[ text ] ?? 1;
}

function pickKey(e) {
    return e.isGroup ? `${e.group_id}:${e.user_id}` : `private:${e.user_id}`;
}

// pixiv 会给没设过自定义 ID 的账号自动分配 user_xxxxxxx 这种占位账号名，没有信息量，不展示
function formatHandle(account) {
    if (!account || /^user_/i.test(account)) return "";
    return `（@${account}）`;
}

export class PixivUserSearch extends plugin {
    constructor() {
        super({
            name: "p站搜画师",
            dsc: "按画师名字搜索pixiv画师",
            event: "message",
            priority: 500,
            rule: [
                { reg: "^#?搜画师\\s*取消\\s*$", fnc: "cancelPick" },
                { reg: "^#?搜画师\\s*(.+?)\\s*(?:第\\s*(\\d+|[零一二两三四五六七八九十]{1,3})\\s*页)?$", fnc: "processUserSearch" },
                { reg: "^\\s*(\\d{1,2})\\s*$", fnc: "processPickNumber" }
            ]
        });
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
        return response.data?.user_previews || [];
    }

    async fetchArtistWorks(userId) {
        const headers = await getAppApiHeaders();
        const response = await axios.get(USER_ILLUSTS_API, {
            headers,
            timeout: 10000,
            params: {
                user_id: userId,
                type: "illust",
                filter: "for_ios"
            }
        });
        return response.data?.illusts || [];
    }

    // pximg 系列域名统一按主域替换：头像走 user-profile 子域，作品图走 i.pximg.net
    buildUrlCandidates(url) {
        if (!url) return [];
        return [ ...PROXY_DOMAINS.map(domain => url.replace(/(?:[\w-]+\.)*pximg\.net/, domain)), url ];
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

    // 固定并发上限的任务池
    async mapLimit(items, limit, worker) {
        const results = new Array(items.length);
        let cursor = 0;
        const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (true) {
                const index = cursor++;
                if (index >= items.length) return;
                results[ index ] = await worker(items[ index ], index);
            }
        });
        await Promise.all(runners);
        return results;
    }

    async sendArtistCard(e, preview, indexLabel) {
        const user = preview.user || preview;
        const { id, name, account, profile_image_urls } = user;

        const works = await this.fetchArtistWorks(id);
        const picked = works.slice(0, ARTIST_WORKS);

        const tasks = [ { kind: "avatar", url: profile_image_urls?.medium } ];
        for (const illust of picked) {
            tasks.push({
                kind: "illust",
                illustId: illust.id,
                url: illust.image_urls?.medium
                    || illust.image_urls?.square_medium
                    || illust.image_urls?.small
            });
        }

        const buffers = await this.mapLimit(tasks, DOWNLOAD_CONCURRENCY, (task) =>
            this.downloadFirstOk(this.buildUrlCandidates(task.url))
        );

        const segments = [
            `${indexLabel}${name}${formatHandle(account)}\n`,
            `画师ID：${id}\n`,
            `主页：https://www.pixiv.net/users/${id}\n`
        ];

        tasks.forEach((task, i) => {
            const buffer = buffers[ i ];
            if (buffer) {
                segments.push(segment.image(buffer));
                if (task.kind === "avatar") segments.push("\n");
            } else if (task.kind === "illust") {
                segments.push(`[作品 ${task.illustId} 加载失败]`);
            }
        });

        if (picked.length === 0) {
            segments.push("\n这位画师没有可展示的作品。");
        }

        const node = {
            user_id: e.user_id,
            nickname: e.sender?.card || e.sender?.nickname || String(e.user_id),
            message: segments
        };
        const forwardMsg = await (e.isGroup
            ? e.group.makeForwardMsg([ node ])
            : e.friend.makeForwardMsg([ node ]));
        await e.reply(forwardMsg);
    }

    async processUserSearch(e) {
        this.clearExpired();

        const match = e.msg.match(/^#?搜画师\s*(.+?)\s*(?:第\s*(\d+|[零一二两三四五六七八九十]{1,3})\s*页)?$/);
        if (!match) return;

        const word = match[1].trim();
        const page = Math.max(1, parsePageNumber(match[2]));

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

            if (!previews.length) {
                await e.reply(page > 1 ? `「${word}」没有第${page}页了。` : `没找到叫「${word}」的画师。`);
                return;
            }

            // 只有一位时不用选，直接出图
            if (previews.length === 1) {
                await e.reply("找到 1 位画师，正在取图...");
                await this.sendArtistCard(e, previews[0], "");
                return;
            }

            const lines = [ `「${word}」第${page}页：共 ${previews.length} 位画师\n` ];
            previews.forEach((item, index) => {
                const { id, name, account } = item.user;
                lines.push(`${index + 1}、${name}${formatHandle(account)}　ID：${id}\n`);
            });
            lines.push(`\n回复序号查看对方作品（${PICK_TTL_MS / 1000} 秒内有效），发「搜画师取消」可放弃。`);

            pendingPicks.set(pickKey(e), {
                previews,
                word,
                page,
                expireAt: Date.now() + PICK_TTL_MS
            });

            await e.reply(lines.join(""));
        } catch (error) {
            logger.error(`[kkp-plugin] 搜画师失败：${error.message}`);
            await e.reply(`发生错误：${error.message}`);
        }
    }

    async processPickNumber(e) {
        const key = pickKey(e);
        const entry = pendingPicks.get(key);
        if (!entry) return false;
        if (Date.now() > entry.expireAt) {
            pendingPicks.delete(key);
            return false;
        }

        const index = parseInt(e.msg.trim(), 10);
        if (!Number.isInteger(index) || index < 1 || index > entry.previews.length) {
            await e.reply(`序号要在 1 到 ${entry.previews.length} 之间。`);
            return true;
        }

        pendingPicks.delete(key);

        try {
            await e.reply("正在取图...");
            await this.sendArtistCard(e, entry.previews[ index - 1 ], `${index}、`);
            return true;
        } catch (error) {
            logger.error(`[kkp-plugin] 取画师作品失败：${error.message}`);
            await e.reply(`发生错误：${error.message}`);
            return true;
        }
    }

    async cancelPick(e) {
        const removed = pendingPicks.delete(pickKey(e));
        await e.reply(removed ? "已取消本次选择。" : "当前没有待选的画师列表。");
        return true;
    }

    clearExpired() {
        const now = Date.now();
        for (const [ key, value ] of pendingPicks) {
            if (now > value.expireAt) pendingPicks.delete(key);
        }
    }
}
