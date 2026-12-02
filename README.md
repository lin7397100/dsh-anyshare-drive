# dsh-anyshare-drive

DSH 侧边栏面板：爱数云盘（AnyShare 5.0）登录、搜索、建目录、上传、预览。

## 搜索为什么只有 20 条？（2026-12-02 修复）

**爱数 search 接口存在硬上限：每次请求固定只返回 20 条文档。**

实测证据（`POST /v1/search?method=search`）：

| 参数 | 实际行为 |
|---|---|
| `rows: 100` | 仍只回 20 条 |
| `rows: 200` | 仍只回 20 条 |
| `start: 20` | 返回的仍是第 1 条开始的那 20 条 |
| `start: 40` / `100` | 同上，分页完全失效 |
| `next` 游标 | 反复返回同一批 |

也就是说 **`start` / `rows` / `next` 三个分页参数全部无效**，单次请求永远拿不到第 21 条以后的结果。

### 破局：深度扫描（并发拆词 + 合并去重）

面板工具栏的「深度扫描」开关（默认开启）会：

1. **拆词**：把查询串按 CJK 汉字串 / 拉丁数字串切开，汉字串枚举所有长度 ≥ 2 的子串
   - `以销定产` → `以销定产 | 以销定 | 销定产 | 以销 | 销定 | 定产`（6 个）
   - `IATF16949` → 保持完整，不拆（避免 `IA`/`AT` 这类噪声）
2. **并发**：每个变体 × 字段作用域（文件名 / 正文 / 两者）各发一次请求，6 并发
3. **合并去重**：按 `docid` 归并，记录命中的变体
4. **排序**：最长变体优先（更精确）→ 命中变体数 → 名称

实测效果：

| 查询 | 浅搜 | 深搜 | 子查询 | 耗时 |
|---|---|---|---|---|
| 以销定产 | 20 | **47** | 18 | 2s |
| 产销协同 | 20 | **113** | 18 | 2s |

> 「以销定产」在文件名中 0 命中，47 份全部来自正文——不是没数据，是接口不给。

### API

`POST /anyshare-api/search`

```jsonc
// 请求
{ "uid": "...", "token": "...", "keys": "以销定产",
  "keysfields": ["basename", "content"],   // 可选，默认两者
  "deep": true }                            // 可选，默认 false

// 深搜响应
{ "ok": true, "hits": 47, "docs": [...],
  "capped": false,      // true 表示受 20 条上限截断
  "scanned": 18,        // 实际子查询数
  "failed": 0,          // 失败子查询数
  "variants": ["以销定产", "以销定", ...] }
```

`capped: true` 时前端会提示「开启深度扫描可检索全部」。

## 部署

三处同源，改完必须全部同步：

```bash
# 1. 源码
C:\Users\lin\WorkBuddy\2026-10-19-14-39-01\dsh-plugins\dsh-anyshare-drive\lib\

# 2. 本地 Windows DSH 桌面版
C:\Users\lin\.dsh\profiles\desktop\node_modules\dsh-anyshare-drive\lib\

# 3. 服务器 10.233.2.32
/data/deepseek-harness/dsh-plugins/dsh-anyshare-drive/lib/
sudo systemctl restart dsh-user@230012
```

GitHub: `lin7397100/dsh-anyshare-drive`

## 环境

- 认证 `192.18.1.113:9998`（RSA-PKCS1v15 加密密码）
- 文档 API `192.18.1.113:9123`
- 可用环境变量覆盖：`ANYSHARE_HOST` / `ANYSHARE_AUTH_PORT` / `ANYSHARE_API_PORT` / `ANYSHARE_PUB_KEY`

## 已知限制

- 搜索接口分页失效（见上），超过 20 条必须走深度扫描
- 深度扫描的拆词是「子串枚举」而非语义同义扩展。想找更全，可换同义说法再搜
  （如 `以销定产` → `产销协同` / `排产` / `订单驱动`，三者合计可覆盖数百份）
- 单文件 20 MB 上限仅针对内联预览；更大文件走 Web UI
（爱数云盘工作台）

DSH 侧边栏插件：点击左侧「爱数云盘」图标 → 弹出面板 → 在面板内操作爱数云盘（AnyShare 5.0）。

参考 `dsh-media-desk` 的交互范式（侧边栏入口 + 主面板 + 顶部标签页），只实现本环境**已实测可用**的功能。

---

## 安装（其他电脑）

### 前置条件

- 已安装 DSH（`@deepseek-ai/dsh`）
- 能找到 DSH 的 profile 目录（默认 `~/.dsh/profiles/web`，Windows 为 `%USERPROFILE%\.dsh\profiles\web`）

### 方式 A：克隆到 profile 的 node_modules（推荐）

```bash
# 1. 进入 profile 的 node_modules
cd ~/.dsh/profiles/web/node_modules

# 2. 克隆
git clone https://github.com/lin7397100/dsh-anyshare-drive.git

# 3. 装依赖（本插件无运行时依赖，vendor 里的库已内置）
cd dsh-anyshare-drive
npm install --omit=dev 2>/dev/null || true
```

Windows PowerShell：

```powershell
cd $env:USERPROFILE\.dsh\profiles\web\node_modules
git clone https://github.com/lin7397100/dsh-anyshare-drive.git
```

### 方式 B：克隆到任意目录 + 软链接

```bash
git clone https://github.com/lin7397100/dsh-anyshare-drive.git ~/plugins/dsh-anyshare-drive
ln -s ~/plugins/dsh-anyshare-drive ~/.dsh/profiles/web/node_modules/dsh-anyshare-drive
```

Windows（管理员 PowerShell）：

```powershell
git clone https://github.com/lin7397100/dsh-anyshare-drive.git $env:USERPROFILE\plugins\dsh-anyshare-drive
New-Item -ItemType SymbolicLink `
  -Path "$env:USERPROFILE\.dsh\profiles\web\node_modules\dsh-anyshare-drive" `
  -Target "$env:USERPROFILE\plugins\dsh-anyshare-drive"
```

### 注册到 bundle

编辑 profile 的 `package.json`，把插件加进 `dsh.profile.bundles`：

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "…其他插件…",
        "dsh-anyshare-drive"
      ]
    }
  }
}
```

### 重启 DSH

```bash
# systemd 管理的实例（如服务器 dsh-user@<userid>）
sudo systemctl restart dsh-user@<userid>

# 非 systemd 的直接启动（示例端口 5000）
pnpm dsh web --host 0.0.0.0 --port 5000 --no-open
```

Windows 直接关掉 DSH 窗口再启动即可。Web 版升级后需**强刷浏览器缓存**（Ctrl+Shift+R），否则会继续跑旧的 JS。

---

## 添加到会话的行为（重要）

勾选文件 → 「添加到会话」/「添加到新会话」后：

- 附件以**草稿芯片**形式挂进目标会话的输入框，**不会自动发送、不触发 Agent 执行**；
- 你在输入框写好请求、点发送后，Agent 才会处理这些附件；
- 若目标会话未打开（历史会话），插件会先打开它建立会话绑定再挂附件，因此会**跳转到该会话**。

此行为在 **Windows 桌面版 DSH** 与 **源码部署的 Web 版 DSH**（同源 bundle，均提供 `conversation.createDrafts` / `input.shell` / `uiWorkspace.openSession`）都可用。

### 服务器部署路径约定（10.233.2.32）

爱数插件在服务器上的唯一部署路径是 `/data/deepseek-harness/dsh-plugins/dsh-anyshare-drive`，profile link 必须是 `link:/data/deepseek-harness/dsh-plugins/dsh-anyshare-drive`。**不要部署到 `/opt/dsh-plugins/`**（那是系统插件目录，会造成双副本分裂）。

如需在服务器上更新：把源码上传到该 /data 路径即可（profile 是指向它的 link，无需改 package.json），然后 `sudo systemctl restart dsh-user@<userid>`。

### 验证安装

启动后浏览器打开 DSH，**左侧栏应出现「爱数云盘」图标**（order 32）。点它 → 出现登录面板即成功。

如果没出现，检查：

```bash
# 1. 插件是否在 node_modules
ls ~/.dsh/profiles/web/node_modules/dsh-anyshare-drive/lib/

# 2. bundle 是否注册
grep anyshare ~/.dsh/profiles/web/package.json

# 3. DSH 启动日志是否有报错
```

---

## 配置（重要）

插件默认代理到 `192.18.1.113`（内网爱数服务器）。**换环境需要改地址**：

```bash
# 编辑 lib/index.js，搜索 ANYS.ASHARE_HOST 或 192.18.1.113
```

也可以不改代码，通过环境变量覆盖（如果 DSH 支持）：

```bash
export ANYSHARE_HOST=你的爱数服务器IP
export ANYSHARE_AUTH_PORT=9998
export ANYSHARE_API_PORT=9123
export ANYSHARE_STORAGE_PORT=9029
```

---

## 功能

### 登录页
- 输入账号、密码
- 「保存用户名和密码」勾选 → 凭据存本机 localStorage，下次打开免输入
- 密码经 RSA（PKCS1 v1.5）加密后提交，不经明文

### 主功能页（顶部 4 个标签）
| 标签 | 功能 | 说明 |
|---|---|---|
| 🔍 搜索 | 文件名 / 正文 / 全文检索 | 支持范围切换，点文件名打开在线预览 |
| 📁 浏览 | 逐级浏览目录 | 面包屑导航，可在任意目录「上传/新建」 |
| 📂 新建 | 新建文件夹 | 可指定父目录 gns 路径 |
| ⬆️ 上传 | 上传文件 | 三步直传，单文件上限 48MB |

### 未实现（受限或不可用，遵循参考文要求）
- 删除 / 重命名 / 移动（共享盘需权限位 32，实测 403）
- 外链分享（需 owner 权限，实测 403 `need be owner`）
- 一次性取根目录（entrydoc / doc 接口本部署返回 400）
- 下载大文件（>20MB 引导到爱数网页端）

## 架构

```
浏览器面板 (lib/client.js, React)
   │  fetch /anyshare-api/<action>   ← 同源，规避 CORS
   ▼
DSH 宿主路由 (lib/index.js, ctx.webServer.register)
   │  RSA 加密 + 转发到 192.18.1.113
   ▼
AnyShare 5.0 (auth:9998 / api:9123 / storage:9029)
```

- host 半用 `ctx.webServer.register({kind:'prefix', path:'/anyshare-api', handler})` 注册代理；
  **必须** `export const inject = ['webServer']`，否则 cordis 报 `cannot get property webServer without inject`。
- browser 半注册 `sidebar.panellist` 和同 id 的 keyed `main` 面板；`exports.inject = ['slots','layout','locale']`。
- 代理接口：`login` / `search` / `list` / `mkdir` / `upload` / `download` / `preview-url`。
- 关键坑：`apiPost` 拼接 query 时，若 path 已含 `?`（如 `/v1/search?method=search`），必须用 `&` 连接 userid/tokenid，否则爱数返回 520 URI 格式错误。

## 部署状态（2026-11-30）

已部署到 `10.233.2.32` 的 DSH web profile：

```
profile : /home/dmx/.dsh/profiles/web
package : <profile>/node_modules/dsh-anyshare-drive   (link 到源目录)
bundle  : dsh.profile.bundles 中已注册（index 15/16）
port    : 5000（手动 node 进程，非 systemd）
```

验证证据：
- host `IMPORT_OK apply,name`
- boot-graph `dsh-anyshare-drive/client.js&rev=a1b001b85d9d`
- bundle `HTTP=200 SIZE=24787`
- 代理端到端：login / search(hits 2771) / list(44 dirs) / mkdir / upload 全部 `ok:true`

## 重启方式（重要：非 systemd）

机器上多个 DSH 实例（3080/3301-3308/5000），**禁止**用宽泛的 `pkill -f dsh`。
只针对 5000：

```bash
# 精确找到 port 5000 的进程并 kill
ps -eo pid,cmd | grep 'dsh web' | grep -- '--port 5000'
kill <那些 pid>
cd /data/deepseek-harness && setsid pnpm dsh web --host 10.233.2.32 --port 5000 \
  --no-open --public-url https://dsj.fjsg.com.cn/dsh/ \
  --trusted-host dsj.fjsg.com.cn --trusted-host dsj.fjsg.com.cn:443 \
  --trusted-host 10.233.2.32:5000 --trusted-host 10.233.2.32 \
  > /home/dmx/dsh-web-restart.log 2>&1 < /dev/null &
```

修改插件代码后：重新上传 `lib/*.js` 到 `<profile>/node_modules/dsh-anyshare-drive/lib/`，再按上面重启 5000。

## 用户使用

1. 浏览器打开 `http://10.233.2.32:5000/`（或 `https://dsj.fjsg.com.cn/dsh/`），用 DSH token 登录
2. 左侧栏出现「爱数云盘」图标（order 32），点击弹出面板
3. 首次需输入爱数账号密码，勾选「保存用户名和密码」后下次免输入
4. 用顶部标签切换搜索 / 浏览 / 新建 / 上传

## 遗留

测试时在「运行改善室临时文件」目录留下两个探针文件（`_dsh_plugin_probe_*` 文件夹、`_dsh_upload_verify_*.txt`），因删除权限受限（403）需在爱数网页端手动清理。
