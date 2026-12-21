# dsh 会话转移 Phase 0 Spike 报告

- 日期：2026-12-22
- 基线：`v0.2.1-rc.2`（tag `dsh-v0.2.1-rc.2`，分支 `c2j/dsh-phase0` 起点；上游后续提交漂移不影响本报告结论）
- 范围：Phase 0 手工验证四问，只做运行时观察与只读源码分析；不实现产品功能、不修改上游源码、不修改/提交/删除未跟踪的 `EvoBuddy/`。
- 验证环境：macOS，Node `v22.22.0`，仓库工作树 `/Users/c2j/orca/workspaces/deepseek-harness/dsh-phase0`；源码构建产物 `apps/cli/lib/bin.js`；第二安装为 npm 安装的同版本 `@deepseek-ai/dsh@0.2.1-rc.2`，隔离目录 `/tmp/dsh-phase0-spike/install-b`。

## 方法与环境限制

真实 API 调用受环境 key 限制：现有 `DEEPSEEK_API_KEY` 发起 headless 请求返回 HTTP 402 `QUOTA: Insufficient Balance`，无法完成对话轮次。为在真实 dsh 运行时中完成存储、resume、repair 与 CLI 行为验证，本次使用 `--patch` 叠加一个本机 OpenAI-compatible mock provider（监听 `127.0.0.1:18931`，仅存在于 `/tmp/dsh-phase0-spike`），不修改任何仓库源码。mock 记录每次模型请求的 messages，用于证明恢复后的历史上下文确实进入了模型请求；会话文件、JSONL 编解码、SQLite/文件存储、CLI、resume 和 crash repair 全部是真实 `0.2.1-rc.2` 实现。

第二安装初始命令：

```sh
mkdir -p /tmp/dsh-phase0-spike
npm install --prefix /tmp/dsh-phase0-spike/install-b --no-audit --no-fund @deepseek-ai/dsh@0.2.1-rc.2
node /tmp/dsh-phase0-spike/install-b/node_modules/@deepseek-ai/dsh/lib/bin.js --version
# 0.2.1-rc.2
node /Users/c2j/orca/workspaces/deepseek-harness/dsh-phase0/apps/cli/lib/bin.js --version
# 0.2.1-rc.2
```

## 总览

| 编号 | 问题 | 结论 | 核心事实 |
|---|---|---|---|
| Q1 | 拷贝真实会话 JSONL 存储到另一份 dsh 安装后 resume 连续性 | **可行** | 保持 `sessions/` 目录布局与 cwd 身份，复制 `session.v4.jsonl.zstd` 后第二安装成功恢复历史并续写同一日志；模型请求中带回上一轮上下文。 |
| Q2 | 中断工具调用后的恢复行为 | **可行** | 真实进程在 bash 工具执行中被 SIGKILL；resume 先追加合成 `tool/result`（`TOOL_OUTCOME_UNKNOWN`）、`step/end`、`turn/end{kind:"interrupted"}`，不自动重试工具，且模型看到 outcome unknown 文本。 |
| Q3 | 项目路径不同时的重绑定行为 | **需改设计** | 当前无自动映射、无静默损坏：不同 cwd、仅搬目录不改 header 都会明确报错；手工改 header.cwd 加搬目录可运行，但历史事件/workspace 仍绑定旧路径。需要显式 rebind/transfer 设计。 |
| Q4 | 跨实例双写者 fence 的可行机制 | **可行** | 现有 JSONL 后端已有进程内 claim + kernel `flock`（`session.lock`），但缺少持久 handoff 标记/epoch、写前 freshness 校验与 `SessionOwnershipLostError` 的抛出路径；补上标记事件、写打开 fence、append/flush epoch 校验即可形成机制。 |

## Q1：连续性（复制真实会话 JSONL 到另一份安装）

结论：**可行**。

预期官方事实：Session 是 append-only 事件日志（`session-persistence`，JSONL 后端，flush 是持久性屏障，单 backend 单写者），日志与 header 足以恢复消息历史。

实验步骤：

```sh
mkdir -p /tmp/dsh-phase0-spike/q1-proj /tmp/dsh-phase0-spike/q1b-src-home /tmp/dsh-phase0-spike/q1b-dst-home
cd /tmp/dsh-phase0-spike/q1-proj
DSH_HOME=/tmp/dsh-phase0-spike/q1b-src-home SPIKE_MOCK_KEY=spike \
  node /Users/c2j/orca/workspaces/deepseek-harness/dsh-phase0/apps/cli/lib/bin.js \
  --profile headless --patch /tmp/dsh-phase0-spike/mock-provider.patch.yml --json \
  "Remember this codeword: ZEBRA-7419. Reply with exactly STORED."
```

创建输出（关键 JSON 行）：

```json
{"type":"session","sessionId":"session-8a23c7d6-70ab-4b13-a494-02dbd6eb8ebf","cwd":"/private/tmp/dsh-phase0-spike/q1-proj"}
{"type":"status","phase":"turn_start","turn":1}
{"type":"text","text":"STORED"}
{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}
```

生成的真实存储（`sessions` 下按 projectKey 分目录）：

```text
-rw-------  /tmp/dsh-phase0-spike/q1b-src-home/sessions/--private-tmp-dsh-phase0-spike-q1-proj--/session-8a23c7d6-70ab-4b13-a494-02dbd6eb8ebf/session.v4.jsonl.zstd
-rw-r--r--  .../session.lock
```

仅复制 `sessions/` 内容到目标 home（保留 sessions 层，避免把 project 目录直接放到 home 根下导致找不到会话）：

```sh
mkdir -p /tmp/dsh-phase0-spike/q1b-dst-home/sessions
cp -R /tmp/dsh-phase0-spike/q1b-src-home/sessions/. /tmp/dsh-phase0-spike/q1b-dst-home/sessions/
cd /tmp/dsh-phase0-spike/q1-proj
DSH_HOME=/tmp/dsh-phase0-spike/q1b-dst-home SPIKE_MOCK_KEY=spike \
  node /tmp/dsh-phase0-spike/install-b/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --profile headless --patch /tmp/dsh-phase0-spike/mock-provider.patch.yml --json \
  --session-id session-8a23c7d6-70ab-4b13-a494-02dbd6eb8ebf \
  "Recall the codeword I gave you earlier. Reply with just that codeword."
```

第二安装 resume 输出（exit 0）：

```json
{"type":"session","sessionId":"session-8a23c7d6-70ab-4b13-a494-02dbd6eb8ebf","cwd":"/private/tmp/dsh-phase0-spike/q1-proj"}
{"type":"status","phase":"turn_start","turn":2}
{"type":"text","text":"ZEBRA-7419"}
{"type":"status","phase":"turn_end","turn":2,"reason":{"kind":"completed"}}
{"type":"final","text":"ZEBRA-7419"}
```

证据链：mock 请求日志显示 resume 请求的 messageRoles 为 `["system","user","user","user","assistant","user"]`，同时包含上一轮用户消息 `ZEBRA-7419` 与上一轮 assistant 文本 `STORED`，mock 据此回复 `ZEBRA-7419`；目标日志从 30 个 JSONL 记录（header 1 + 事件 29）解码，turn 1 为 seq 0..19，turn 2 追加 seq 20..28，文件从 10851 字节增长到 18187 字节，仍为同目录下 `session.v4.jsonl.zstd`。说明复制真实 JSONL 存储后，第二份安装可连续读取历史、恢复上下文并继续写同一日志。

初始化注意事项：复制前应确保源进程已 `flush` 并关闭写句柄（本次创建进程已正常退出）；目标与源使用相同 cwd 路径及相同的路径标准化结果；macOS 上 `realpath` 会将 `/tmp` 规范化为 `/private/tmp`。

## Q2：中断工具调用（日志尾部为未完成工具调用）

结论：**可行**。

预期官方事实：checkpoint-policy 在工具/模型边界 fail-closed；中断工具调用的恢复结果是 outcome unknown（不自动重试）；崩溃修复由 `interruptedTurnClosers` 生成闭合事件。

实验步骤：用 mock provider 返回真实 `bash` tool call，命令启动后写标记并 `exec sleep 30`；在工具启动后约 0.8 秒对 dsh 进程发送 `SIGKILL`，随后清理工具子进程并检查日志。

```sh
# 创建会话（mock 在收到 SPIKE_CALL_BASH 时输出 bash tool_call）
cd /tmp/dsh-phase0-spike/q2-proj
DSH_HOME=/tmp/dsh-phase0-spike/q2-src-home SPIKE_MOCK_KEY=spike \
  node /Users/c2j/orca/workspaces/deepseek-harness/dsh-phase0/apps/cli/lib/bin.js \
  --profile headless --patch /tmp/dsh-phase0-spike/mock-provider.patch.yml --json \
  "SPIKE_CALL_BASH run the command"
# 检测到工具标记后：
kill -9 <dsh_pid>
```

中断前日志（`zstd -dc .../session.v4.jsonl.zstd`，尾段）：

```text
15 assistant/message [{"type":"tool-call","id":"call_spike_1","name":"bash",...}]
16 tool/call {"turn":1,"step":1,"callId":"call_spike_1","name":"bash",...}
17 job/registered {"jobId":"bash-...","owner":"session-ad00cd48-...","kind":"bash",...}
has tool/result: false has step/end: false has turn/end: false
```

`tool/call` 已被 checkpoint flush 持久化；`job/registered` 是 bash tool 的 job 注册事件，最后没有 `tool/result`/`step/end`/`turn/end`。将 `sessions/` 复制到目标 home 后用第二安装 resume：

```sh
cd /tmp/dsh-phase0-spike/q2-proj
DSH_HOME=/tmp/dsh-phase0-spike/q2-dst-home SPIKE_MOCK_KEY=spike \
  node /tmp/dsh-phase0-spike/install-b/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --profile headless --patch /tmp/dsh-phase0-spike/mock-provider.patch.yml --json \
  --session-id session-ad00cd48-f9fe-460a-98fe-41c07a7c706c \
  "Continue after interruption and tell me what happened."
```

resume 输出（exit 0）：turn 2 正常启动并完成，最终文本 `RESUMED-AFTER-UNKNOWN`。恢复后的日志中，新 turn 之前按顺序出现合成闭合事件：

```text
18 tool/result {"error":{"name":"ToolOutcomeUnknownError","code":"TOOL_OUTCOME_UNKNOWN"},"content":{"id":"interrupted-tool-result-call_spike_1-18","role":"tool","toolCallId":"call_spike_1","isError":true,"content":[{"type":"text","text":"The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly."}]}}
19 step/end
20 turn/end {"kind":"interrupted"}
21 session/end-seed
22 agent/inbox/spliced
23 turn/start
...
```

证据链：mock 的 resume 请求 messageRoles 为 `["system","user","user","user","assistant","tool","user"]`，`hasOutcomeUnknown=true`，模型看到合成 tool result 的英文未知结果文本；原工具副作用计数文件 `q2-tool-runs.log` 保持 1 行（只执行一次，未自动重试），日志中也没有第二次 `tool/call`。恢复行为与官方事实一致：合成 `TOOL_OUTCOME_UNKNOWN` + `step/end` + `turn/end{kind:"interrupted"}`，不自动重放工具；源码对应 `packages/core/session/src/repair.ts:15`、`:18`、`:34`、`:188-189`、`:209` 及 `packages/core/agent-loop/src/index.ts:879-891`（write-open 后读取日志、计算 closers 并在同一 handle 中 append）。

设计提示：会话转移/交接应在日志处于平衡状态（无未闭合 turn/tool）时执行；若源日志本身处于中断状态，目标恢复时的 repair 行为应保留上述 fail-closed 语义，不可在 handoff 侧静默丢弃或重放工具调用。

## Q3：项目路径重绑定

结论：**需改设计**。

实验分三步记录当前真实行为（均使用第二安装 `0.2.1-rc.2`）：

### 3a. 同一存储、不同 cwd resume：明确拒绝

```sh
mkdir -p /tmp/dsh-phase0-spike/q3-other-proj
cd /tmp/dsh-phase0-spike/q3-other-proj
DSH_HOME=/tmp/dsh-phase0-spike/q1b-dst-home SPIKE_MOCK_KEY=spike \
  node /tmp/dsh-phase0-spike/install-b/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --profile headless --patch /tmp/dsh-phase0-spike/mock-provider.patch.yml --json \
  --session-id session-8a23c7d6-70ab-4b13-a494-02dbd6eb8ebf "Say hello from another path."
```

输出（exit 1）：

```json
{"type":"error","message":"session \"session-8a23c7d6-70ab-4b13-a494-02dbd6eb8ebf\" was recorded in \"/private/tmp/dsh-phase0-spike/q1-proj\", not \"/private/tmp/dsh-phase0-spike/q3-other-proj\""}
```

来源：`packages/bundle/headless/src/index.ts:212-230` 的 `assertAdoptable` 要求 `header.cwd === cwd`，否则抛出 `session "<id>" was recorded in ..., not ...`；API 侧同样有 `ApiSessionCwdConflict`（`packages/api/session-controller/src/agent.ts:33-42`、`:466-467`、`:485-486`）。

### 3b. 搬移会话目录但 header.cwd 不改：明确报损坏，不静默

把源 `session.v4.jsonl.zstd` 放到新 projectKey 目录 `--private-tmp-dsh-phase0-spike-q3-new-proj--`，从新目录 resume：

```text
exit 1
{"type":"error","message":"failed to observe session \"session-8a23c7d6-70ab-4b13-a494-02dbd6eb8ebf\": corrupt session log \"/tmp/dsh-phase0-spike/q3-rebind-home/sessions/--private-tmp-dsh-phase0-spike-q3-new-proj--/session-8a23c7d6-70ab-4b13-a494-02dbd6eb8ebf/session.v4.jsonl.zstd\": header id \"session-8a23c7d6-70ab-4b13-a494-02dbd6eb8ebf\" and cwd identify \"/tmp/dsh-phase0-spike/q3-rebind-home/sessions/--private-tmp-dsh-phase0-spike-q1-proj--/session-8a23c7d6-70ab-4b13-a494-02dbd6eb8ebf/session.v4.jsonl.zstd\""}
```

来源：`packages/session/session-persistence-jsonl/src/index.ts:1573-1589`（`findLog` 按 id 在所有 project 目录查找并拒绝多目录重复 id）与 `:1601-1627`（`assertStoredIdentity` 用 `header.id + header.cwd + version + compression` 重新计算预期物理路径，不一致即 corrupt）。因此仅搬目录既不自动映射，也不会静默读到错误项目。

### 3c. 手工改 header.cwd + 搬目录：可启动，但历史路径与 workspace 仍绑定旧值

在目标 home 中解码原日志、仅把首行 header 的 `cwd` 改为 `/private/tmp/dsh-phase0-spike/q3-new-proj`、按校验和 zstd frame 重写并把目录放到新 projectKey 下，再从新目录 resume：exit 0，turn 2 成功输出 `ZEBRA-7419`。但解码恢复后的日志可见：

```text
header cwd: /private/tmp/dsh-phase0-spike/q3-new-proj
seq 9  user/message  oldPath=true  newPath=false   # 历史 runtime context 文本仍包含 /private/tmp/dsh-phase0-spike/q1-proj
seq 25 user/message  oldPath=false newPath=true    # 新 turn 的 runtime context 才使用新路径
```

其他当前绑定关系：`WorkingDirectoryService` 的投影初始值取 `header.cwd`，后续只由 `working-directory/change` 事件更新（`packages/session/working-directory/src/index.ts:83-87`、`:142-147`）；workspace 注册表以 `realpath` 规范化的 canonical path 创建并按其匹配，路径成员校验/缺失目录状态依赖旧绝对路径（`packages/workspace/workspace/src/index.ts:224-243`、`:496-505` 等）。也就是说，文件级手工改 header 只能绕过启动检查，不会重写历史事件里的旧绝对路径，也不会迁移 workspace storage 的路径绑定。

### 结论与设计修正建议（Q3）

- 当前行为判定：**无自动映射、无静默损坏，全部 fail-loud**；但跨机器/跨目录转移在现有产品行为下无法直接用，手工改 header 仅属未支持的绕过，会造成历史路径残留和 workspace 绑定不一致。因此判定 **需改设计**。
- 建议设计显式 transfer/rebind 流程：目标路径经 `realpath` 校验且存在（或受控创建）；在同一事务/锁内完成 header 更新、日志目录原子迁移（projectKey 与 `header.cwd` 重新一致）、记录审计事件（含旧路径→新路径映射与操作者/时间，供 UI/模型/后续查询识别）；对历史事件中的绝对路径引用确定策略（不静默重写原始事件日志；可保留历史并在当前 runtime context/working-directory 投影中显式切换，或提供受限迁移记录）；同步更新 workspace registry 中的路径/成员关系；若目标路径不存在或身份不匹配，继续 fail-closed 报错，不自动猜测映射。
- 保持 `assertStoredIdentity`、headless `assertAdoptable`、API `ApiSessionCwdConflict` 的 fail-closed 校验，不通过放宽校验来“兼容”旧 cwd；路径 rebind 应与 Q4 handoff/fence 协同（先阻止双写，再执行路径迁移）。

## Q4：跨实例双写者 fence 可行机制

结论：**可行**（现有锁基础可复用，但需要补充持久 handoff 标记与写前 refresh/epoch fence 设计；未实现产品代码）。

### 现状源码证据

- **跨进程锁**：`packages/session/session-persistence-jsonl/src/lease.ts:1-24`、`:70-115` 使用 kernel `flock(2)`（POSIX）或 named kernel semaphore（Win32）锁住会话目录的 `session.lock`；write-open 现有会话时获取，create 在首次 materialize 前获取（`packages/session/session-persistence-jsonl/src/index.ts:347-378`、`:423-439` 及 `storage.ts:ensureLease()`）。争用抛 `SessionAlreadyOwnedError`（`packages/session/session-persistence/src/errors.ts:31-36`）；进程死亡或 descriptor 关闭时内核自动释放；活但卡住的持有者没有过期抢占（注释明确：防止恢复的 append 撕裂日志）；POSIX unlink 锁文件会丧失 inode 互斥。
- **进程内单写者**：`storage.ts` 的 `JsonlBackendTracker.claimWrite`（`:429-431`）与 `writers` map 拒绝同进程重复 write handle；`adopt`/`release` 维护路由。
- **写入与路由路径**：`Session.append` 先同步改内存日志并同步发 `session/event`（`packages/core/session/src/index.ts:872-892`）；JSONL 后端在 `storage.ts:549-566` 监听 `session/event`，通过 `enqueueLive` 进入最长 200ms 批缓冲（`storage.ts:36`、`:274-281`），`session/flush` 监听器执行 `drainLive + flush`（`:554-561`）。`persistContiguous`（`:319-343`）依赖内存中的 `state.cursor` 和 `assertContiguous`，**没有在 append/flush 前重读持久日志或 durable ownership 的 freshness 校验**。
- **checkpoint fail-closed**：`packages/session/session-checkpoint-policy/src/index.ts:33-35`、`:64-70`、`:72-77` 在 `llm/stream`、`tools/execute`、`agent/pre-step` 之前调用 `ctx.sessions.flush(session)`；flush 失败阻止下游 adapter/tool 调用；aborted tool 返回 `TOOL_ABORTED_BEFORE_DISPATCH`（`:10`、`:40-50`）。`SessionStore.flush` 在 `packages/core/session/src/index.ts:1319` 分发 `session/flush` 并抛出监听器失败。
- **声明但未使用的 ownership 失败**：`SessionOwnershipLostError`（`packages/session/session-persistence/src/errors.ts:50-62`）文档明确为跨进程 lease 层声明，现有 in-process backends 从未抛出，是 fence 的天然返回错误类型。

### 建议机制（源侧 handoff 标记 + 拒绝 append）

1. **只追加的 durable handoff/ownership 记录**：定义持久事件/记录（例如 `session/handoff` 与可选的 `session/handoff-accepted`，名称可按 SessionEventMap 规范最终确定），携带单调递增的 `epoch`、owner instance id（以及必要的时间/原因）。该记录必须是新 harness 认识、旧 harness fail-closed 的必需事件（不可设为 `ignorable: true` 静默跳过）；若现有 v4 判别器无法阻止旧版本安全解释，应按仓库格式规则考虑 bump `SESSION_FORMAT_VERSION` 与相邻迁移链（当前 `SESSION_FORMAT_VERSION=4`，`packages/core/session/src/types.ts:90`）。
2. **源侧安全交接**：只在日志平衡（无打开 turn/step/tool，必要时先走 repair 闭合）且 `flush` 成功后追加 handoff 记录；追加成功返回后，源 side 关闭/封印写 handle（或标记为只读并撤销写权限），停止 agent 继续发出模型/工具调用；此后该 handle 的 `append`/`flush` 一律失败并抛 `SessionOwnershipLostError`。因为 live `session/event` 写入是异步批缓冲，源侧封印必须同时覆盖缓冲 drain；建议封印前调用 flush 屏障，封印后拒绝所有新事件进入持久层。
3. **目标侧写打开 fence**：`open(id, 'write')` 在取得 kernel lock 并读取冷日志后检查最后一条 handoff/ownership 状态。默认（普通 resume）若日志处于 handed-off 且未被本 epoch 显式接受，则拒绝写打开并返回明确的 typed refusal，不创建新 turn；只有显式 takeover/accept 流程（校验源已封印/日志平衡/目标策略允许）才能追加下一次 epoch 的接受记录并继续写入。共享文件系统上仍由 kernel lock 阻止活源与目标同时持有写权限（返回 `SessionAlreadyOwnedError`）；但不应只依赖 flock，因为复制/离线存储没有共享锁。
4. **写入前 freshness + epoch fence**：在 `persistContiguous`（以及首次 materialize 的 `persistHeader`）前，在锁保护下校验 handle 记录的 ownership/epoch 与持久日志最后 handoff/ownership 状态一致（可读日志尾部标记或独立 durable sidecar；sidecar 需原子写并纳入崩溃恢复）。若发现被更新 epoch 取代，抛 `SessionOwnershipLostError`，不得继续 append；`session/flush` 应把该错误传到 checkpoint-policy，令后续模型/工具副作用 fail-closed。对于 `Session.append` 已先写入内存日志、后台持久化随后失败的窗口，agent/loop 必须收到持久化失败并停止，不能把内存状态当作成功；失败后的 handle 应关闭并按错误指引重新打开。
5. **与 transfer / path rebind 的关系**：handoff 记录适合作为转移协议的写入 fence 起点：先源侧 handoff（封印写）→ 再由目标在明确接受的 epoch 下执行路径 rebind/接管，避免迁移过程中源进程继续写旧日志；若源日志有未完成工具调用，handoff 应拒绝或要求先闭合，以保留 Q2 的 outcome-unknown 语义。

### 局限与未决点

- 离线复制一份尚未 handoff 的日志副本无法仅靠副本自身发现源仍能写（需要外部协调/源侧删除或退役证明/集中 epoch registry）；本次机制能阻断“已 handoff 的日志被旧写者继续 append”和“共享存储上的活双写”，但不能把任意离线副本的并发假象变成可检测事实。
- `flock` 仅对共享且支持相同锁语义的存储上的活进程有效；POSIX 删除锁文件会破坏 inode 校验，且活而卡死的持有者会一直持锁到进程退出（现有 lease 注释已声明，不做过期抢占）。
- 新 handoff 事件/格式改变会影响旧 harness、SDK 与持久化类型检查，需按仓库兼容性与迁移规则评审；不要把 handoff 事件做成可静默忽略的记录。
- 本次为验证与机制建议，不包含产品实现；未改上游源码。

## 清理与复现记录

所有临时文件位于显式固定路径 `/tmp/dsh-phase0-spike`（源码构建通过的产物只存在于被忽略的 `lib/`/构建缓存，不提交）；其中 mock provider 仅用于本地实验，实验结束后停止并用显式固定路径清理，不作为产品交付物。工作树内除本报告外不修改上游源码；不 push。
