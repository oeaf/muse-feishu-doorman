# Muse Feishu Doorman（飞书门童 + 定时敲门 + 多账号自动审批）

运行在**任意一台稳定在线的外部电脑或服务器**（Linux 服务器 / macOS / 家用小主机等）上的纯 Node.js 总控服务，用来管理一个或多个 Muse.ai 沙箱账号，彻底解决沙箱空闲休眠失联与外联审批卡住的问题。

> **完整双端方案（互链）**
> - **沙箱内（每个 Muse 账号各装一次）**：[`oeaf/feishu-bridge-keepalive`](https://github.com/oeaf/feishu-bridge-keepalive) —— 飞书对话桥 + 三层零 Token 自愈保活
> - **外部总控端（本仓库，一台外部机器管 N 个 Muse）**：[`oeaf/muse-feishu-doorman`](https://github.com/oeaf/muse-feishu-doorman) —— 飞书门童按需敲门 + 每 30 分钟定时敲门双保险 + 24 小时外联自动审批

---

## 核心能力（纯协议级，零浏览器、零大模型 Token）

1. **按需飞书门童敲门**：通过飞书官方长连接（WebSocket）接收指令，**无需公网 IP、无需域名、无需回调地址**。在飞书给门童发 `唤醒` 或 `唤醒 1号`，0.5 秒内调用 Muse 官方纯 HTTP 唤醒接口 `POST https://muse.ai/api/hatch/vm/wake`，约 15~25 秒唤醒休眠中的沙箱并自动恢复飞书对话。
2. **定时敲门双保险**：内置定时器默认每 **30 分钟**（可配置）对所有托管账号静默执行一次纯 HTTP 敲门，主动防休眠、不刷屏飞书。
3. **401 自动续登**：若 30 天 `hatch_sess` 失效或尚未登录，自动调用纯 HTTP 登录刷新会话并补敲。
4. **多账号 24 小时外联自动审核**：配合 `bytehola/muse-guardian` 的 `MuseAutoApprove` 模块，为每个账号按独立目录隔离运行 10 秒轮询，自动按目标域名永久放行（`allow_always`）Muse 的外联审批请求（如向外部 API 发送 `POST` 请求）。

```text
飞书消息
  ├── 平时：直接与 Muse 飞书桥对话（每 30 分钟定时敲门双保险 + 24h 自动审批）
  └── 意外休眠时：给【飞书门童】发「唤醒 1号」
                    ↓（飞书长连接 WSClient，0 Token）
              外部宿主机（Linux / macOS / 任意常开电脑）
                    ├── POST https://muse.ai/api/hatch/vm/wake（纯 HTTP，零浏览器）
                    └── ~20s 后沙箱醒来 → 沙箱内 feishu-bridge-keepalive 拉起飞书桥并补收消息
```

---

## 快速部署（任意 Linux / macOS 外部机器）

### 1. 环境要求
- Node.js >= 20
- 能够稳定访问 `open.feishu.cn`（直连）与 `muse.ai`（直连或通过可选 HTTP 代理）

### 2. 拉取本仓库与底层审批模块

```bash
mkdir -p ~/muse-guardian
cd ~/muse-guardian

# 1. 拉取飞书门童（本仓库）
git clone https://github.com/oeaf/muse-feishu-doorman.git doorman
cd doorman && npm install && cd ..

# 2. 拉取 MuseAutoApprove 纯 Node.js 登录/审批核心，并启用多账号目录隔离
git clone https://github.com/bytehola/muse-guardian.git repo
cd repo/MuseAutoApprove && npm install && cd ../..
node doorman/scripts/patch-paths.mjs ~/muse-guardian/repo/MuseAutoApprove/work/paths.cjs
```

### 3. 配置飞书门童应用
1. 在飞书开放平台创建一个企业自建应用，开启「机器人」能力。
2. 权限开通：`im:message`、`im:message.p2p_msg:readonly`、`im:message:send_as_bot`（如拉群 @ 需加 `im:message.group_at_msg:readonly`）。
3. 事件与回调 → 订阅方式选择 **使用长连接接收事件（WebSocket）** → 添加事件 `im.message.receive_v1` → 创建版本并发布。
4. 复制配置模板并填入 `appId`、`appSecret` 与账号列表：

```bash
cp ~/muse-guardian/doorman/config.example.json ~/muse-guardian/doorman/config.json
chmod 600 ~/muse-guardian/doorman/config.json
# 编辑 config.json 填入飞书 AppID / AppSecret 与账号别名
```

> **代理说明（可选）**：
> - `config.json` 中的 `museProxy` 默认留空（直连）。
> - 部分云服务器机房 IP（如部分 AWS EC2 直连）登录虽可成功，但 `GET /api/session` 可能被 Muse 软拦截返回 `unavailable`。若遇到此情况，给 `museProxy` 填入可用的 HTTP 代理地址（例如 `http://127.0.0.1:PORT`）即可；代理**仅作用于 `muse.ai` 请求**，不影响飞书长连接直连。

### 4. 添加第一个 Muse 账号并测试

```bash
mkdir -p ~/muse-guardian/accounts/account1/{data,log}
cat > ~/muse-guardian/accounts/account1/data/credentials.json << 'EOF'
{"email":"your_email@example.com","password":"your_muse_password"}
EOF
chmod 600 ~/muse-guardian/accounts/account1/data/credentials.json

# 单次纯 HTTP 敲门测试（会自动完成首次登录、发现 vmId 并发送 wake）
node ~/muse-guardian/doorman/doorman.mjs --wake-once account1
```

看到 `HTTP 200 / wake_requested` 即代表全链路打通。

### 5. 启动常驻服务

**前台直接启动测试：**
```bash
# 启动飞书门童 + 30 分钟定时敲门
bash ~/muse-guardian/doorman/scripts/run-doorman.sh

# （另开终端）启动某账号的 24 小时外联自动审核守护
bash ~/muse-guardian/doorman/scripts/run-account.sh account1
```

**生产环境后台常驻与开机自启：**
- **Linux（systemd）**：参考 [`templates/muse-doorman.service`](templates/muse-doorman.service) 与 [`templates/muse-account@.service`](templates/muse-account@.service)
- **macOS（launchd）**：参考 [`templates/com.muse.doorman.plist`](templates/com.muse.doorman.plist)
- **任意平台（PM2）**：`pm2 start ~/muse-guardian/doorman/doorman.mjs --name muse-doorman`

---

## 飞书门童指令

直接私聊飞书门童机器人（或在群里 `@门童`）：

| 指令 | 效果 |
| :--- | :--- |
| `状态` | 精简查看下次定时敲门时间、各账号会话与最近敲门结果 |
| `唤醒` / `敲门` / `唤醒 全部` | 立即对所有托管账号发送纯 HTTP 唤醒 |
| `唤醒 1号` / `唤醒 account1` | 精准唤醒指定别名或账号 |
| `放行 1号` | 立即触发一次外联审批自动放行 |
| `列表` / `帮助` | 查看所有已托管账号与指令说明 |

---

## 后续新增账号（30 秒）

1. 新建 `~/muse-guardian/accounts/<账号名>/data/credentials.json`（权限 `600`）。
2. 在 `~/muse-guardian/doorman/config.json` 的 `accounts` 中追加一条 `{ "id": "<账号名>", "aliases": ["2号", "<账号名>"], "autoWake": true }`。
3. 重启门童服务（以及按需启动该账号的 `run-account.sh <账号名>` 自动审核守护）。

---

## 安全提醒

- `config.json`（含飞书密钥）、`accounts/*/data/credentials.json`、`accounts/*/data/cookies.json` 均已加入 `.gitignore`，请务必保持 `chmod 600` 权限，切勿提交到公开仓库。
