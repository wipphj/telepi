# telepi

通过 Telegram 远程驱动**本地** Pi Agent 会话的纯后台守护进程（headless daemon）。

- 流式回复：思考过程 + 正文增量实时推送（800ms 节流编辑，非阻塞）；结束后一次性替换为最终 Markdown
- 会话持久化：**完全由 Pi SDK 负责**（JSONL 自动落盘），崩溃/重启后自动恢复同一条会话（`pi -c` 语义）
- 指令优先使用 Pi 原生能力：`/new` = `runtime.newSession()`、`/compress` = `session.compact()`、`/stop` = `session.abort()`、`/model` = `modelRuntime.getAvailable()` + `session.setModel()`
- 天然继承全局 Pi 配置：`~/.pi/agent/AGENTS.md`、memory（pi-memory 扩展：MEMORY.md / daily 日志 / scratchpad）、skills、models
- 审计日志按天分文件（`logs/audit-YYYY-MM-DD.log`），默认保留 7 天
- 工业级健壮性：offset 原子持久化（fsync）、单实例 pidfile、Telegram 409 冲突自检、长文本分片、编辑串行队列、429/5xx 退避、白名单 fail-fast
- 附件收发：接收 TG 图片/文档（图片作为 Pi ImageContent，其余落到 `tmp/inbound/` 供 agent 读取，任务结束清理）；Pi 原生 tool `send_file` 可把工作目录或 `out/` 内文件发回当前聊天（50MB 上限）
- 工具调用审批：`APPROVAL_MODE=dangerous` 时通过 inline button 确认高风险操作（rm -rf/sudo/git push/允许目录外写文件等），超时或发送失败自动拒绝；`/stop` 会取消所有待确认请求。`APPROVAL_WRITE_ROOTS` 可额外放开 write/edit 目录（默认 `<项目根>/..` 与 `/tmp`；`.env`、`.git`、`node_modules` 仍会询问）
- 定时提醒（reminder 型）：agent 通过 `schedule` 工具创建 once/interval/cron（`Asia/Shanghai`，日字段支持 `L` 最后一天、`L-1` 倒数第二天）提醒，到点直接发 TG，不调用模型（0 token）；`/schedule list|cancel|enable|disable` 管理；持久化 `schedules.json`，重启 24h 内迟到补发并标注延迟
- **内置 Web 渠道（可选，`WEB_ENABLED=1` 才启动，默认关闭）**：telepi 主进程内置 HTTP+SSE 服务（默认 `127.0.0.1:8787`，`WEB_TOKEN` 参数注入鉴权），无需停 telepi；TG 与网页共享同一 active session、同一串行队列与同一份会话 JSONL（只有 telepi 进程读写）。自包含静态页（无构建链）：流式回复、Markdown 渲染、图片上传/显示、左侧滑出历史会话（搜索/切换/新建/重命名/删除）、危险工具审批按钮、定时提醒管理、费用 footer。API：`/api/state` `/api/sessions` `/api/messages` `/api/prompt` `/api/stop` `/api/session/new|switch|rename|delete` `/api/approval` `/api/schedules` `/api/events`（SSE）
- 精确 RMB 计费：deepseek-flash 按北京时间高峰/空闲逐条 assistant 时间戳计价（高峰=工作日 9-12/14-18，周末与法定节假日空闲；节假日表 `src/china-holidays.ts`）；其他模型按 USD 估算折 RMB 并标「估算」；每条回复末尾用 `-----` 分隔附上 `💰 本次 ¥x · 今日 ¥y`，当天累计持久化 `usage-daily.json`（启动时从 session JSONL 重建校对）

## 架构

```
Telegram ──getUpdates(长轮询, offset 持久化)──> telepi ──Pi SDK──> 本地 Pi Agent 会话
   <──流式编辑/分片发送──────────────────────────── JSONL 自动落盘
                                                       ~/.pi/agent/sessions/--home-evan-telepi--/
```

**会话语义（方案 1）**：telepi 有专用工作目录 `/home/evan/Code/telepi`，Pi SDK 按 cwd 编码隔离会话
（`~/.pi/agent/sessions/--home-evan-telepi--/`）。`SessionManager.continueRecent(cwd)` 每次启动续
"最近那条会话"——telepi 从不产生第二个会话文件（除 `/new` 手动开新线，旧线保留为存档，可用
`pi -r` 找回），因此崩溃、部署重启后永远是同一条会话。

**消息处理模型（双循环）**：

- 轮询循环：`getUpdates` 持续收消息（不阻塞），逐条校验白名单后把文本推入 FIFO 队列
- 消费循环：单用户串行，一条处理完再取下一条；agent 跑长任务时新消息仍可入队排队
- 例外：`/stop` 不进队列，即时处理（中断正在跑的任务）
- offset 只在本批 update 全部处理完后统一落盘（`handleUpdate` 内部出错也会确认，避免无限重放）

## 目录结构

```
/home/evan/Code/telepi/
├── src/
│   ├── index.ts    # 入口：pidfile 单例、信号/崩溃处理、组装
│   ├── config.ts   # 环境变量解析与校验（fail-fast）
│   ├── logger.ts   # 按天审计日志 + 7 天保留
│   ├── state.ts    # Telegram offset 持久化（原子写 + fsync，只前进）
│   ├── tg.ts       # Telegram 客户端（退避/超时/分片/编辑串行队列/Markdown 兜底）
│   ├── agent.ts    # Pi SDK 桥接（continueRecent + 流式 + abort + compact + newSession + 模型）
│   └── daemon.ts   # 长轮询引擎 + 串行消费队列（命令分发、409/401 致命退出）
├── test/           # node:test 单元测试（state / tg 工具函数）
├── deploy/telepi.service  # systemd unit
├── dist/           # 构建产物（npm run build，systemd 运行的就是这里）
├── logs/           # audit-*.log
├── state.json      # Telegram offset（运行时生成）
└── telepi.pid      # 单实例锁（运行时生成）
```

## 配置（.env，参考 .env.example）

| 变量 | 必填 | 说明 |
|------|------|------|
| `TELEGRAM_BOT_TOKEN` | ✅ | BotFather 提供的 token |
| `ALLOWED_CHAT_IDS` | ✅ | 允许驱动的 chat id，逗号分隔。**留空直接拒绝启动**（fail-safe：宁可不服务，也不开门） |
| `LOG_RETENTION_DAYS` | 否 | 审计日志保留天数，默认 7 |
| `POLL_TIMEOUT_SEC` | 否 | getUpdates 长轮询超时，默认 20 |
| `OUT_DIR` | 否 | `send_file` 允许发送的 out 目录，默认 `<项目根>/out` |
| `INBOUND_DIR` | 否 | 入站附件临时目录，默认 `<项目根>/tmp/inbound` |
| `APPROVAL_MODE` | 否 | 工具调用审批：`off` / `dangerous`（默认）/ `all` |
| `APPROVAL_WRITE_ROOTS` | 否 | write/edit 免审批的额外目录，逗号分隔；默认 `<项目根>/..`（即 `/home/evan/Code`）与 `/tmp`；`.env`、`.git`、`node_modules` 仍会询问 |
| `APPROVAL_TIMEOUT_SEC` | 否 | 审批等待超时秒数，超时自动拒绝，默认 120 |
| `SCHEDULE_FILE` | 否 | 定时提醒持久化文件，默认 `<项目根>/schedules.json` |
| `USAGE_DAILY_FILE` | 否 | 每日 RMB 费用累计文件，默认 `<项目根>/usage-daily.json` |
| `COMMAND_LOG_FILE` | 否 | 斜杠指令输出记录（JSONL），默认 `<项目根>/commands.jsonl`，供 Web 刷新后恢复 `/status` 等输出 |
| `WEB_ENABLED` | 否 | Web 渠道开关，设为 `1` 才启动 HTTP 服务；默认关闭（`0`） |
| `WEB_HOST` | 否 | Web 渠道监听地址，默认 `127.0.0.1`（NPM 反代可改 `0.0.0.0` 或 LAN IP；请勿直接暴露公网） |
| `WEB_PORT` | 否 | Web 渠道端口，默认 `8787` |
| `WEB_TOKEN` | 否 | Web 登录 token，可通过环境变量 / `.env` / systemd EnvironmentFile 注入；`WEB_ENABLED=1` 时必填 |

`chat id` 可对 bot 说一句话后用 `getUpdates` 或第三方 bot 查询；telepi 日志里也会记录被拒绝的
`CHAT_DENIED` chatId。

## 使用

```bash
cd /home/evan/Code/telepi
npm install
cp .env.example .env   # 填入 token 与 chat id，chmod 600 .env
npm run dev            # 开发（tsx 直跑，无需构建）
npm run typecheck      # 类型检查
npm test               # 单元测试
npm run build && npm start   # 本地生产模式
```

启动时会通过 `getMe` 自检 token 并调用 `setMyCommands` 注册命令菜单（共五项）：

| 指令 | 行为 |
|------|------|
| `/new`（别名 `/clear`） | 开启全新会话（Pi 原生 `/new`，旧会话存档） |
| `/compress` | 手动触发 Pi 原生上下文压缩（可选；自动压缩默认已开启） |
| `/model` | 不带参数列出当前已配置认证的可用模型；`/model <名称>` 切换（支持部分匹配，如 `/model amd`、`/model DeepSeek-V4-Flash`，匹配到多个会要求精确指定）。切换会持久化为默认并自动校准思考级别 |
| `/status` | 会话状态（文件/ID/消息数/模型/思考级别）+ 系统负载（进程与主机运行时长/负载/内存/RSS） |
| `/stop` | 中断当前进行中的任务（abort：杀 bash 进程树、中断工具调用与生成），不排队、即时生效 |

隐藏指令：`/session`（仅显示会话文件与会话 ID）。其余任何文本都作为 prompt 驱动 agent。

`/model` 每次会先 `modelRuntime.refresh({ allowNetwork: false })` 重读本地 models 配置，
因此新增/修改自定义模型（如 amd provider）无需重启服务。

### 流式回复细节

- 收到 prompt 先发一条 `⏳ 思考中...` 占位消息，随后节流编辑（800ms）刷新：思考过程截断 800 字符 + 正文预览
- 最终回复只发送正文（不含思考过程）：短文本直接编辑为 Markdown，Markdown 解析失败自动降级为纯文本
- 超过 3900 字符：删除预览消息，按 4096 分片（优先在换行处切、不切断 emoji 代理对）发送
- `/stop` 中断时不发送半截结果，预览直接改为 `⏹ 已中断`

## 部署（systemd）

```bash
npm run build                     # 必须先构建，unit 运行的是 dist/index.js
sudo cp deploy/telepi.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now telepi
journalctl -u telepi -f
```

unit 要点：`Restart=always`（崩溃/409 退出后自动拉起）、`EnvironmentFile=/home/evan/Code/telepi/.env`
（由 systemd 注入环境变量，与 dotenv 等效，避免 .env 权限问题）、stdout/stderr 进 journald。
改代码后需 `npm run build && sudo systemctl restart telepi`。

## 故障排查

- `409 Conflict`：已有另一个实例在轮询（检查重复部署/僵尸进程），telepi 会主动退出，由 systemd 拉起
- `401`：token 无效，启动自检 `getMe` 即失败并退出
- `NETWORK_DISCONNECTED`：网络中断，指数退避重试（cap 3 分钟），恢复后记 `POLLING_NETWORK_RECOVERED`
- 重复执行同一条消息：at-least-once 语义，崩溃发生在"处理完成前确认 offset"之间时会重放（日志可见）
- 同一时刻只允许一个进程打开该会话 JSONL：不要在终端 `pi -c` 并发续 telepi 的会话文件
- `DUPLICATE_INSTANCE`：pidfile 探活到存活进程，拒绝启动第二实例（陈旧 pidfile 会被自动覆盖）

## Web 渠道（可选）

在 `.env` 设置 `WEB_ENABLED=1` 与 `WEB_TOKEN` 后启动 telepi，访问 `http://127.0.0.1:8787/`（或通过 gate Nginx Proxy Manager 反代 `pi.gate.home`）。

- 页面首次打开输入 `WEB_TOKEN`（也可用 `/?token=...` 自动登录，随后会从地址栏清除并存入 localStorage）
- 网页发的消息与 TG 共用同一个串行队列与当前 session；在网页切换历史会话也会同步改变 TG 当前绑定的 session（任务运行中禁止切换/新建）
- 审批请求同时广播到网页与 TG inline 按钮，任一渠道先决定生效；超时/关闭仍 fail-closed 拒绝
- 图片通过 JSON base64 上传（≤8 张、总计 ≤20MB），历史消息里的图片直接以缩略图显示；`send_file` 工具仍通过 Telegram 发送文件
- SSE 事件流 `/api/events?token=...` 含 `user_message`、`delta`、`turn_finished`、`approval_requested/decided`、`session_changed`、`schedule_changed` 与初始 `state`
- 安全：只监听 127.0.0.1；API 全部校验 Bearer/查询 token；静态页不含敏感数据；会话文件只允许访问当前 session 目录下的 `.jsonl`

## 已知限制

- 单用户模型：消息串行处理（agent 同一时刻只跑一个 prompt），队列会堆积但不丢；没有背压/上限
- 暂不处理语音/视频/贴纸等消息，仅确认 offset
- 受 Telegram 标准 Bot API 限制：入站文件下载上限 20MB、出站文件上传上限 50MB；`send_file` 仅允许发送 cwd 与 `out/` 目录内的普通文件
- 相册（media group）会有约 0.8s 合并延迟；单次最多 8 张图片
- 会话文件与 telepi 进程强绑定：telepi 运行期间不要用其他 Pi 实例续写同一会话
- Web 端暂不支持上传非图片文件；Web 会话切换/新建在任务运行中会被拒绝（需等待或先停止）
