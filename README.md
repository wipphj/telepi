# telepi

通过 Telegram 远程驱动**本地** Pi Agent 会话的纯后台守护进程（headless daemon）。

- 流式回复：思考过程 + 正文增量实时推送（800ms 节流编辑，非阻塞）；结束后一次性替换为最终 Markdown
- 会话持久化：**完全由 Pi SDK 负责**（JSONL 自动落盘），崩溃/重启后自动恢复同一条会话（`pi -c` 语义）
- 指令优先使用 Pi 原生能力：`/new` = `runtime.newSession()`、`/compress` = `session.compact()`、`/stop` = `session.abort()`、`/model` = `modelRuntime.getAvailable()` + `session.setModel()`
- 天然继承全局 Pi 配置：`~/.pi/agent/AGENTS.md`、memory（pi-memory 扩展：MEMORY.md / daily 日志 / scratchpad）、skills、models
- 审计日志按天分文件（`logs/audit-YYYY-MM-DD.log`），默认保留 7 天
- 工业级健壮性：offset 原子持久化（fsync）、单实例 pidfile、Telegram 409 冲突自检、长文本分片、编辑串行队列、429/5xx 退避、白名单 fail-fast

## 架构

```
Telegram ──getUpdates(长轮询, offset 持久化)──> telepi ──Pi SDK──> 本地 Pi Agent 会话
   <──流式编辑/分片发送──────────────────────────── JSONL 自动落盘
                                                       ~/.pi/agent/sessions/--home-evan-telepi--/
```

**会话语义（方案 1）**：telepi 有专用工作目录 `/home/evan/telepi`，Pi SDK 按 cwd 编码隔离会话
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
/home/evan/telepi/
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

`chat id` 可对 bot 说一句话后用 `getUpdates` 或第三方 bot 查询；telepi 日志里也会记录被拒绝的
`CHAT_DENIED` chatId。

## 使用

```bash
cd /home/evan/telepi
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

unit 要点：`Restart=always`（崩溃/409 退出后自动拉起）、`EnvironmentFile=/home/evan/telepi/.env`
（由 systemd 注入环境变量，与 dotenv 等效，避免 .env 权限问题）、stdout/stderr 进 journald。
改代码后需 `npm run build && sudo systemctl restart telepi`。

## 故障排查

- `409 Conflict`：已有另一个实例在轮询（检查重复部署/僵尸进程），telepi 会主动退出，由 systemd 拉起
- `401`：token 无效，启动自检 `getMe` 即失败并退出
- `NETWORK_DISCONNECTED`：网络中断，指数退避重试（cap 3 分钟），恢复后记 `POLLING_NETWORK_RECOVERED`
- 重复执行同一条消息：at-least-once 语义，崩溃发生在"处理完成前确认 offset"之间时会重放（日志可见）
- 同一时刻只允许一个进程打开该会话 JSONL：不要在终端 `pi -c` 并发续 telepi 的会话文件
- `DUPLICATE_INSTANCE`：pidfile 探活到存活进程，拒绝启动第二实例（陈旧 pidfile 会被自动覆盖）

## 已知限制

- 单用户模型：消息串行处理（agent 同一时刻只跑一个 prompt），队列会堆积但不丢；没有背压/上限
- 图片、语音、文件等无文本消息不驱动 agent，仅确认 offset（文件回传能力见 backlog：`send_file` custom tool）
- 会话文件与 telepi 进程强绑定：telepi 运行期间不要用其他 Pi 实例续写同一会话
