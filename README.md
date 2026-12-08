# LiteBrowse

**一个给「人」和「AI」都能用的轻量浏览器。**
服务端代理渲染 + 正文提取，无需本地 Chromium，专为 **0.5 vCPU / 1 GB RAM** 的免费容器设计（实测常驻内存约 150–220 MB）。

> A lightweight browser for **humans and AI agents**. Server-side HTML rewriting for people, clean Markdown extraction for LLMs — no headless Chromium, fits a 0.5 vCPU / 1 GB free tier.

---

## ✨ 能力一览

### 给「人」用
- 打开 `/` 就是一个浏览器界面：地址栏、前进/后退、刷新、主页。
- 页面经由服务端反向代理（`/p?url=`）加载，自动重写链接 / 图片 / CSS / 表单，点击链接仍停留在代理内。
- **阅读模式**（阅读按钮）：一键把当前页面抽成干净正文，去掉广告、导航、侧栏。
- 服务端 Cookie 罐：登录态由服务器转发，即使在沙箱 iframe 中也能保持登录会话。

### 给「AI」用（纯 JSON 接口，适合 LLM / Agent / MCP）
| 接口 | 说明 |
|---|---|
| `GET /api/read?url=` | 完整抽取：`title / description / og:* / canonical / headings / links / markdown / text` |
| `GET /api/text?url=` | 只要可读纯文本 |
| `GET /api/html?url=` | 原始 HTML（上游原样） |
| `GET /api/links?url=` | 页面所有绝对链接 |
| `GET /api/meta?url=` | 标题、描述、OpenGraph、canonical、语言 |
| `GET /api/search?q=` | 联网搜索（DuckDuckGo → Bing → 百度 自动回退），返回 `{title,url,snippet}` |
| `GET /api` | 机器可读的接口索引（给 Agent 自描述用） |
| `GET /healthz` | 健康检查 |

`url` 支持绝对地址或裸域名（自动补 `https://`）。返回示例：

```json
{
  "url": "https://www.ruanyifeng.com/blog/2024/01/weekly-issue-287.html",
  "title": "科技爱好者周刊（第 287 期）",
  "description": "...",
  "headings": [{"level":"h1","text":"..."}],
  "links": [{"text":"...","href":"https://..."}],
  "linkCount": 42,
  "textLength": 6398,
  "markdown": "# 标题\n\n正文……",
  "text": "标题 正文……"
}
```

---

## 🧠 它为什么这么轻？

不做 Headless Chromium（动辄 300 MB+ 内存、构建镜像巨大），而是：

1. **抓取**：Node 原生 `fetch` 拉取目标页面（手动跟随重定向 + 服务端 Cookie 罐）。
2. **改写**：用 `cheerio` 把 `href/src/srcset/action/CSS url()` 全部改写成 `/p?url=<绝对地址>`，注入 `<base>` 与一个 `postMessage` 桥接脚本，让页面在 iframe 中照常显示、点击仍然走代理。
3. **提取**：`cheerio` 去掉脚本/导航/广告等噪声，挑出 `article/main` 主体，再用 `turndown` 转成 Markdown 给 AI。

结果：单进程约 **190 MB RSS**、CPU 占用极低，完美压在 **0.5 vCPU / 1 GB** 免费套餐内。

---

## 🚀 在 Cloady 上部署（0.5 vCPU / 1 GB 免费档）

本项目自带 `Dockerfile`，Cloady 会优先用它构建。

1. 登录 <https://cloady.com> → 新建/进入一个 workspace（免费档：所有 app 合计 ≤ 0.5 vCPU / 1 GB / 5 GB）。
2. **New application** → 选择 **GitHub repository**，粘贴本仓库地址（公开仓库可直接部署；私有仓库需先 Connect GitHub）。
3. 区域任选（US / Germany / Japan 等开放免费档的区域都可以）。
4. **Launch / Deploy**。构建完成后会得到一个 `https://<app>.cloady.app` 之类的 HTTPS 地址。
5. 打开该地址即是浏览器界面；AI 直接调用 `https://<你的地址>/api/read?url=...`。

> 应用监听 `process.env.PORT`，绑定 `0.0.0.0`，Cloady 会自动注入端口与 TLS，无需额外配置。
> 免费档 7 天无流量会被暂停，访问一次即恢复。

### 命令行部署（可选）
```bash
# 按 Cloady CLI 文档登录后
cloady deploy --repo https://github.com/<owner>/litebrowse
```

---

## 💻 本地运行

```bash
npm install
PORT=3000 npm start
# 打开 http://localhost:3000
```

或使用 Docker：

```bash
docker build -t litebrowse .
docker run -p 3000:3000 litebrowse
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `PUBLIC_ORIGIN` | 由请求推导 | 反向代理后的对外地址（如 `https://browse.example.com`），用于生成代理链接 |
| `PROXY_URL` | 空（直连） | 全局出口代理，如 `socks5://user:pass@host:port` 或 `http://host:port`；也可用 `?proxy=` 按请求覆盖 |

---

## 🌐 使用代理（HTTP / SOCKS5）

浏览器支持把「抓取上游」这一步走的**出口代理**切成 HTTP(S) 或 SOCKS5。有三种设置方式，优先级从高到低：

1. **单次请求**（AI 最方便）：在任意接口后加 `?proxy=`：
   ```bash
   curl "https://<你的域名>/api/read?url=https://github.com/&proxy=http://user:pass@host:port"
   curl "https://<你的域名>/api/read?url=https://github.com/&proxy=socks5://user:pass@host:port"
   ```
2. **整页浏览（会记住）**：`/p?url=...&proxy=...` 设置后，该会话（`lb_sid` cookie）后续的图片/CSS/子资源都会走同一代理；用 `?proxy=off` 清除，回到直连。前端界面右上角「代理」按钮就是干这个的。
3. **全局默认**：设环境变量 `PROXY_URL`，所有请求默认走它。

支持的 scheme：`http://`、`https://`、`socks5://`、`socks4://`（都支持 `user:pass@`）。

> **不支持 `sstp://`、`pptp://`、`l2tp://`、`wireguard://`。** 这些是操作系统级 VPN 隧道（如 SSTP = PPP over HTTPS），不是 HTTP/SOCKS 代理，应用进程无法自己拨号；在 0.5 vCPU / 1 GB 的免费容器里也没有 root、`/dev/ppp`、`NET_ADMIN` 去建隧道。要用它们必须在容器/宿主机层面跑 `sstpc` 等，再把流量当系统代理。传这些 scheme 会返回明确报错。

---

## ⚠️ 已知取舍（诚实说明）

- **不执行页面 JavaScript**：这是「轻量」的核心取舍。纯 SSR / 内容型站点（新闻、博客、文档、维基、论坛）体验很好；强依赖前端渲染的 SPA 可能显示不全。
- **单页交互 / XHR**：由页面 JS 发起的跨域请求不走代理，少数站点可能需要“打开原页面”。
- **SSRF 面**：它本质是一个“能访问任意 URL 的浏览器”，部署到公网时请自行评估是否需要对内网地址做限制（可在 `normalizeUrl` 处加白/黑名单）。

---

## 🗂 目录结构

```
server.js          # Express 入口：路由、代理、会话、搜索
src/rewrite.js     # HTML/CSS 链接改写 + base + 桥接脚本注入
src/extract.js     # 正文抽取 → Markdown / 文本 / 元数据 / 链接
src/session.js     # 内存 Cookie 罐（按会话，登录态转发）
src/proxy.js       # 出口代理：HTTP(S) / SOCKS5 dispatcher（undici + socks）
public/index.html  # 人类浏览器 UI（地址栏 / 前进后退 / 阅读模式）
Dockerfile         # Cloady / 任意容器平台构建
```

---

## 📄 License

MIT
