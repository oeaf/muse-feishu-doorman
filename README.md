# Muse Feishu Doorman v2.0

运行在任意稳定在线外部宿主机（macOS / Linux / 常开主机）上的纯 Node.js 总控套件，用于统一托管多个 Muse.ai 沙箱账号，覆盖飞书/微信消息直连、生图生视频媒体回传、Web 控制台邮箱验证码加号、定时敲门防休眠与外联审批自动放行。

---

## 一、系统架构与四大核心能力

```text
飞书消息（长连接 WSClient）   微信消息（iLink 长轮询）   浏览器（127.0.0.1:8336）
          │                            │                          │
          ▼                            ▼                          ▼
     doorman.mjs                 wx-doorman.mjs              panel/panel.mjs
  (多机器人/绑定/群发)       (默认全静音/ws error重试)      (状态监控/日志/OTP加号)
          │                            │                          │
          └──────────────┬─────────────┴──────────────────────────┘
                         ▼
         muse-chat.cjs（Noise XX WebSocket + /fs/read 媒体回传）
         POST https://muse.ai/api/hatch/vm/wake（纯 HTTP 定时/按需敲门）
         bytehola/muse-guardian / MuseAutoApprove（多账号隔离自动审批）
```

1. **飞书门童（`doorman.mjs` + `muse-chat.cjs`）**：基于飞书官方长连接 `WSClient`，无需公网 IP、域名或回调地址。支持多机器人（`admin` 管理模式 / `user` 专属绑定模式）、用户自助绑定、群发并行下发、纯 HTTP 唤醒、外联放行，并通过 `hatch-web` 前台通道直连对话及自动回传生成图片与 MP4 视频（自动探测 `duration` 与截取封面帧）。
2. **微信独立门童（`wx-doorman.mjs` + `adapters/weixin-ilink.mjs`）**：与飞书完全隔离的独立微信 iLink 通道，支持多微信机器人与图片/视频/文件 AES-128-ECB 加密上传回传。默认全静音直回（不刷中间进度提示），遇到 `ws error` / 连接断开 / RPC 超时时自动调用 `doorman.mjs --wake-once` 敲门唤醒并重试一次。
3. **Web 可视化控制台（`panel/panel.mjs` + `panel/public/`）**：监听 `127.0.0.1:8336`，实时展示各托管账号守护心跳、会话状态、代理连通性、最近敲门结果与脱敏日志抽屉；内置纯 HTTP 邮箱 + 6 位验证码登录流程，无需浏览器即可一键新增账号或对老号原地重登解封（清除 `LOGIN_BLOCKED` 熔断锁）。
4. **定时保活与自动审批**：默认每 30 分钟（可配置）对开启 `autoWake` 的账号静默执行一次 `POST /api/hatch/vm/wake`，遇 `401/403` 自动调用 `MuseAutoApprove` 刷新会话补敲；配合 `bytehola/muse-guardian` 为每个账号按独立目录运行 10 秒轮询外联审批放行守护。

---

## 二、目录结构

```text
muse-feishu-doorman/
├── doorman.mjs                    # 飞书门童主程序（长连接/直连对话/媒体回传/定时敲门）
├── muse-chat.cjs                  # Muse Noise XX WS 对话与沙箱媒体下载工作进程
├── wx-doorman.mjs                 # 微信独立门童主程序（默认全静音直回/自动敲门重试）
├── adapters/
│   └── weixin-ilink.mjs           # 微信 iLink 长轮询与 AES-128-ECB 媒体收发适配器
├── panel/
│   ├── panel.mjs                  # Web 控制台后端（纯 HTTP OTP 登录/状态/日志/运维）
│   ├── run-panel.sh               # 控制台启动脚本（支持环境变量覆盖）
│   └── public/                    # 零构建静态前端（index.html / style.css / app.js）
├── panel-client/                  # Windows 远程通过 SSH 隧道打开控制台模板
│   ├── start_panel.ps1
│   ├── stop_panel.ps1
│   ├── start_panel.bat
│   └── stop_panel.bat
├── scripts/
│   ├── patch-paths.mjs            # 给 MuseAutoApprove 打多账号目录隔离补丁
│   ├── wx-login.mjs               # 通用微信 iLink 扫码登录脚本（输出 600 权限凭据）
│   ├── run-doorman.sh             # 飞书门童启动脚本（保持飞书直连）
│   ├── run-wx-doorman.sh          # 微信门童启动脚本（保持 iLink 直连）
│   └── run-account.sh             # 单账号自动审批守护启动脚本
├── templates/
│   ├── com.muse.doorman.plist     # macOS launchd 飞书门童模板
│   ├── com.muse.panel.plist       # macOS launchd Web 控制台模板
│   ├── muse-doorman.service       # Linux systemd 飞书门童模板
│   ├── muse-panel.service         # Linux systemd Web 控制台模板
│   └── muse-account@.service      # Linux systemd 单账号自动审批守护模板
├── config.example.json            # 飞书门童配置模板
├── wx-config.example.json         # 微信门童配置模板
└── package.json
```

---

## 三、从零到一完整安装

### 1. 环境要求
- Node.js >= 20
- 飞书视频回传（提取封面与时长）需要宿主机已安装 `ffmpeg` / `ffprobe`
- 宿主机能正常访问 `open.feishu.cn`（直连）、`ilinkai.weixin.qq.com`（直连）与 `muse.ai`（直连或通过可选 HTTP 代理）

### 2. 拉取仓库并安装依赖

```bash
mkdir -p ~/muse-guardian
cd ~/muse-guardian

# 1. 拉取本仓库
git clone https://github.com/oeaf/muse-feishu-doorman.git doorman
cd doorman && npm install && cd ..

# 2. 拉取底层审批/登录模块 bytehola/muse-guardian 并启用多账号隔离
git clone https://github.com/bytehola/muse-guardian.git repo
cd repo/MuseAutoApprove && npm install && cd ../..
node doorman/scripts/patch-paths.mjs ~/muse-guardian/repo/MuseAutoApprove/work/paths.cjs
```

### 3. 配置 `config.json` 与代理说明

```bash
cp ~/muse-guardian/doorman/config.example.json ~/muse-guardian/doorman/config.json
chmod 600 ~/muse-guardian/doorman/config.json
```

代理规则说明：
- `museProxy` 默认留空（`""`，直连）。
- 部分云服务器机房 IP 直连 `muse.ai` 可能遇到软拦截（例如 `/api/session` 返回 `unavailable`）。此时给 `config.json` 与 `wx-config.json` 的 `museProxy` 填入宿主机可用的 HTTP 代理地址（例如 `"http://127.0.0.1:10808"`），以及给 `run-account.sh` 导出 `MUSE_PROXY`。
- 代理**仅作用于 `muse.ai` 请求**；`run-doorman.sh` 与 `run-wx-doorman.sh` 会自动清除进程级代理环境变量，确保飞书与微信链路直连不被干扰。

### 4. 快速自检

```bash
cd ~/muse-guardian/doorman
npm run self-test
```

---

## 四、三种接入方式分步说明

### 方式 A：Web 可视化控制台（邮箱 + 6 位验证码添加 / 续期账号）

启动控制台（默认监听 `http://127.0.0.1:8336`，复用 `doorman/node_modules/undici`，无需额外安装依赖）：

```bash
bash ~/muse-guardian/doorman/panel/run-panel.sh
```

支持的环境变量：
- `MUSE_GUARDIAN_DIR`：默认 `~/muse-guardian`
- `DOORMAN_DIR`：默认 `$MUSE_GUARDIAN_DIR/doorman`
- `LAUNCHD_LABEL_PREFIX`：macOS `launchd` 标签前缀，默认 `com.muse.doorman.`
- `PANEL_HOST` / `PANEL_PORT`：默认 `127.0.0.1` / `8336`

**打开方式 1：macOS / Linux 本机直开**
直接访问 `http://127.0.0.1:8336`，点击右上角「+ 添加 Muse 账号」（或老号卡片上的「验证码重登」），输入 Muse 邮箱并点击「发送验证码」，填入 6 位数字验证码后会自动完成：
1. 纯 HTTP 完成 OTP 验证与 OIDC bootstrap，写入 `accounts/<id>/data/cookies.json`（权限 `600`）与 `muse-config.json`。
2. 清除旧的 `LOGIN_BLOCKED` 熔断标记（如存在）。
3. 将账号写入 `doorman/config.json`（新增模式）。
4. 在 macOS 上自动生成并加载 `${LAUNCHD_LABEL_PREFIX}<id>.plist` 守护，并重载飞书门童（Linux 请按下方 `systemd` 模板启动对应实例）。

**打开方式 2：Windows 远程通过 SSH 隧道连接**
将 `panel-client/` 目录复制到 Windows 本机后，替换占位符或通过环境变量传入：

```powershell
# 方式一：环境变量 + 双击 start_panel.bat
$env:MUSE_SSH_USER = 'YOUR_USER'
$env:MUSE_SSH_HOST = 'YOUR_HOST'
$env:MUSE_SSH_KEY  = 'C:\path\to\YOUR_SSH_KEY'
.\panel-client\start_panel.bat

# 方式二：直接传参给 PowerShell 脚本
.\panel-client\start_panel.ps1 -SshUser YOUR_USER -SshHost YOUR_HOST -KeyFile D:\keys\YOUR_SSH_KEY
```

关闭隧道执行 `.\panel-client\stop_panel.bat`（或 `stop_panel.ps1`），按命令行端口转发特征精准停止，不误杀其他 `ssh.exe`。

---

### 方式 B：接入飞书长连接机器人

1. 在飞书开放平台创建企业自建应用，开启「机器人」能力。
2. 开通权限：`im:message`、`im:message.p2p_msg:readonly`、`im:message:send_as_bot`（如拉群 @ 需加 `im:message.group_at_msg:readonly`）。
3. 事件与回调中将订阅方式设为 **使用长连接接收事件（WebSocket）**，添加事件 `im.message.receive_v1` 并发布版本。
4. 编辑 `~/muse-guardian/doorman/config.json`，填入 `feishu.appId`、`feishu.appSecret`（单机器人）或 `bots` 数组（多机器人，支持 `mode: "admin"` 或 `mode: "user"` + `bindAccount`）。
5. 启动飞书门童：

```bash
bash ~/muse-guardian/doorman/scripts/run-doorman.sh
```

常用飞书指令（私聊门童或群内 @ 门童）：

| 指令 | 效果 |
| :--- | :--- |
| `1号 <内容>` / `发 1号 <内容>` | 直连指定 Muse 账号对话或生图/生视频并回传结果 |
| `绑定 1号` / `解绑` / `绑定列表` / `我是谁` | 将当前飞书账号绑定到默认 Muse，绑定后无需前缀直发 |
| `群发 <目标> <内容>` | 并行向多个或全部 Muse 下发指令（例：`群发 1,2 查状态`、`群发 1-2 画一张海报`） |
| `唤醒` / `敲门` / `唤醒 1号` | 立即调用纯 HTTP 接口唤醒休眠沙箱 |
| `状态` | 查看所有账号心跳、会话、绑定人数与定时敲门时间 |
| `放行 1号` | 手动触发一次外联审批自动放行 |
| `列表` / `帮助` | 查看托管账号列表与指令说明 |

---

### 方式 C：接入微信独立门童

微信通道与飞书完全隔离，使用独立的 `wx-config.json` 与 `logs/wx-bindings.json`。

1. **一行命令扫码登录获取凭据（不硬编码任何账号名）**：

```bash
cd ~/muse-guardian/doorman
node scripts/wx-login.mjs --name account1
# 或自定义输出路径
node scripts/wx-login.mjs --out ~/muse-guardian/doorman/secrets/wx-account1.json --timeout 180
```

终端会输出扫码链接（若本地已安装 `qrcode-terminal` 还会直接渲染字符二维码）。手机微信扫码确认后，凭据以 `0600` 权限自动保存。

2. **配置 `wx-config.json`**：

```bash
cp ~/muse-guardian/doorman/wx-config.example.json ~/muse-guardian/doorman/wx-config.json
chmod 600 ~/muse-guardian/doorman/wx-config.json
```

填入 `accounts` 与 `bots`（`tokenFile` 指向刚才生成的 `secrets/wx-account1.json`）。`mode` 设为 `"user"` 时专绑 `bindAccount` 对应 Muse，`mode` 设为 `"admin"` 时支持 `绑定` / `群发` / `状态` / `我是谁` 等指令。

3. **启动微信独立门童**：

```bash
bash ~/muse-guardian/doorman/scripts/run-wx-doorman.sh
```

核心特性：
- **默认全静音直回**：不会先发“正在处理请稍候”的过渡消息，拿到 Muse 文本或媒体后直接原路发回。
- **`ws error` 自动敲门重试**：当底层连接报 `ws error`、`websocket`、`ECONNRESET`、`ECONNREFUSED`、`closed` 或 `RPC timeout` 时，自动触发 `doorman.mjs --wake-once <accountId>` 唤醒沙箱，等待 15 秒后自动重试一次。

---

## 五、开机常驻模板说明

### 1. macOS（`launchd`）
仓库提供两个模板：`templates/com.muse.doorman.plist` 与 `templates/com.muse.panel.plist`。将其中的 `YOUR_USER` 替换为本机用户名（如需要可自定义 `LAUNCHD_LABEL_PREFIX`），复制到 `~/Library/LaunchAgents/` 后加载：

```bash
cp templates/com.muse.doorman.plist ~/Library/LaunchAgents/com.muse.doorman.plist
cp templates/com.muse.panel.plist ~/Library/LaunchAgents/com.muse.doorman.panel.plist
launchctl load ~/Library/LaunchAgents/com.muse.doorman.plist
launchctl load ~/Library/LaunchAgents/com.muse.doorman.panel.plist
```

### 2. Linux（`systemd`）
仓库提供 `templates/muse-doorman.service`、`templates/muse-panel.service`、`templates/muse-account@.service`。替换其中的 `YOUR_USER` 后安装：

```bash
sudo cp templates/muse-doorman.service /etc/systemd/system/
sudo cp templates/muse-panel.service /etc/systemd/system/
sudo cp templates/muse-account@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now muse-doorman muse-panel muse-account@account1
```

### 3. PM2（跨平台）

```bash
pm2 start ~/muse-guardian/doorman/doorman.mjs --name muse-doorman
pm2 start ~/muse-guardian/doorman/wx-doorman.mjs --name muse-wx-doorman
pm2 start ~/muse-guardian/doorman/panel/panel.mjs --name muse-panel
pm2 save
```

---

## 六、安全注意事项

- `config.json`、`wx-config.json`、`secrets/`、`accounts/`、`logs/`、`tmp/`、`*.bak*`、`wx_qr_poll*.cjs`、`*.png` 均已在 `.gitignore` 中排除，切勿强制提交到任何公开仓库。
- 凭据文件（`config.json`、`wx-config.json`、`secrets/*.json`、`accounts/*/data/cookies.json`）均应保持 `chmod 600` 权限。
- Web 控制台默认仅绑定 `127.0.0.1:8336`，没有内置多用户鉴权，**请勿直接暴露到公网**；远程访问请始终走 SSH 本地端口转发隧道。
- 在配置飞书与微信机器人时，建议填入 `allowedOpenIds` / `allowedUserIds` 白名单限制可调用用户。
