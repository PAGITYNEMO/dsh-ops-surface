# dsh-ops：从约束经济学出发的重审与重构（2.3.0）

> 对象：<https://github.com/T-Auto/dsh-ops>（0.5.0 candidate，`main` @ 2026-10-29）
> 方法：在真实 DSH 宿主（`@deepseek-ai/* 0.2.0-rc.2`）上启动真实插件栈，用 `cl100k_base` 实测线上字节；每个论断对应一个可重跑的文件。
> 交付：本报告 + `dsh-ops-surface` 2.3（5 个工具、464 tokens、零提示词、57 项断言、两道门禁、形状摩擦基准）。

> 说明：原 2.1 版报告在一次 PowerShell 写回时发生编码损坏，无法逐字恢复；本文件是按同一组实测与设计重写的 2.2 版。数值与门禁仍来自 `test/`。

---

## 0. 一句话结论

**问题不是“约束太多”，也不是“约束太硬”，而是约束被放在了按请求计费的位置上。**

dsh-ops 用「每请求恒定支出」去买「每次调用偶发节省」，而两者方向相反：它把每请求固定成本抬到宿主的 **3.92 倍**（2 898 vs 739），同时让最常用的 `read` 比宿主更贵。它不是“用能力换 token”——在主轴上它两头都输；它真正赢的只有一处，批处理读，而那一处被埋在 15 个工具的第 6 位。

重构后的形状不是“少约束”，也不是“软约束”，而是**按传播次数给约束定价**：常驻位置只留下“每次都必须知道”的位；其余全部下沉到错误、结果尾部、观察表和一次性的重定向钩子里。名称变了、参数宽容了、边界可续读了、开销从 2 898 降到 464——而模型的先验一次都没有被要求改写。

---

## 1. 先校准尺子

宿主五个文件工具的真实基线是 **739**，不是 615：

| 段落 | tokens |
| --- | ---: |
| `tool:read` | 26 |
| `tool:write` | 27 |
| `tool:edit` | 27 |
| `tool:glob` | 16 |
| `tool:grep` | 28 |
| **schema** | **615** |
| **合计** | **739** |

| 配置 | schema | 提示词 | 每请求 | 相对宿主 |
| --- | ---: | ---: | ---: | ---: |
| 宿主原生 | 615 | 124 | **739** | 1.00× |
| dsh-ops 0.5.0 | 2 294 | 604 | **2 898** | **3.92×** |
| `dsh-ops-surface` 2.0 | 511 | 0 | 511 | 0.69× |
| `dsh-ops-surface` 2.2（本次） | **464** | **0** | **464** | **0.63×** |

宿主的 124 tokens 恰恰说明**跨工具路由**值得常驻，而不是“提示词本身有罪”。正确的批评是：v1 的 604 tokens 里，绝大部分没有在做路由决策。

---

## 2. 算法底层：约束是什么，代价怎么记

### 2.1 约束是对动作分布的编码

模型生成一次工具调用，等价于先发一个协议头（工具名 + 参数），再发载荷。协议头的合法性不由 schema 的“严格程度”决定，而由**模型先验分布与 schema 的 KL 距离**决定。`file_path` 与 `path` 的差别不是两个字符，是两个分布。

- schema 字节数是线性成本，按请求数付；
- 协议头写错的概率是指数成本，按“独立决策数”放大。

v1 的 604 tokens 提示词试图用散文压这个概率，但离决策点有 600 tokens；schema 里的 `path` + `expectedRevision` 又把两个高熵决策留给了模型。**它同时付出了线性成本，又没有买到指数收益。**

### 2.2 五种传播位置，五个价格

| 位置 | 传输次数 | 单次价格 | 适用条件 |
| --- | --- | --- | --- |
| 系统提示词 | 每请求 × 每子 agent | ~600 | 跨工具的路由决策 |
| 工具 schema | 每请求 | ~100/工具 | 每次都要用的形状 |
| 工具结果尾部 | 每次调用，且只在截断时 | ~9 | 续读句柄 |
| 错误消息 | 只在违反时 | ~20 | 语义约束 |
| 宿主钩子（deny reason） | 只在误调用时 | ~21 | 改名后的重定向 |

v1 的错误是把第三、四、五类约束全部上提到第一类。这不是“约束太多”，是**约束被放在了按请求计费的位置**。

### 2.3 放置定理

把约束 $c$ 放在位置 $p$ 的期望成本：

```
E[cost(c, p)] = price(p) × transmissions(p) + P(violation) × C × calls
```

`C` 是一次返工的代价（≈ 整个上下文重发）。最优位置是让两项之和最小，而不是让字节数最小。

三条推论：

1. **恒真的事实不该被编码。** `complete=true`、`revision=…`、`TruncatedBy: none` 的 `P(violation)=0`，第一项却是每请求付费。
2. **低概率的语义约束应该活在错误里。** 越界、歧义、只读、二进制：`P` 小、`C` 大。
3. **高概率但只在特定时刻需要的形状，应该活在结果尾部。** 续读只在截断时出现，而截断意味着下一步必然要续读。

### 2.4 砍 schema 的盈亏平衡点

删掉一条 `d` tokens 的说明，若使首次调用失败概率上升 `p`：

```
收益 = d × N requests
损失 = p × k × C
盈亏平衡：p* = d·N / (k·C)
```

取 `d=10, N=50, k=10, C=30 000`，`p* = 0.17%`。一条 10-token 说明只要能阻止 1/600 次失败，就该保留。判别标准不是长短，而是“这一位是否改变动作分布”。

---

## 3. 对五条建议的校正

1. **续读句柄**：宿主已经做了最便宜的版本（18 tokens 的 `Use offset=…`）。JSON handle 每次截断 ~30 tokens，携带的信息却可推导。2.2 用 `[+N lines; offset=K]`，9 tokens，且能直接续读；只有推导不出来的续读点才需要显式句柄。
2. **上下文提示**：触发点必须是数据，不是报错。真正贵的是“不报错的失败”（例如 `{file_path}` 被读成空结果）。2.2 在魔数、BOM、路径类型、越界上给一行提示，而不是等错误。
3. **宽容解析**：方向对，但“纠正回执”在每次别名调用上都付费，而调用已经成功。2.2 的规则是**语法静默、语义出声**：拼写修复不产生字节；只有改变了结果的修复（丢弃文件、钳制范围、把未知键当路径）才写一行。
4. **`defer_loading`**：在这个宿主上省不了固定字节。路由不支持时标志被剥离，完整工具表仍发出；支持时买的是缓存命中，不是 token。真正能省的是**不要增加符号**：把能力复用进已有工具名（`read` 同时吃文件、批量、UTF-16）。
5. **隐藏官方工具 + 重定向存根**：存根永远出现在 schema 里（60–90 tokens/请求），只为一次误调用。宿主提供 `tools/pre-execute`：零固定字节，只在误调用那一次付 21 tokens，并给出可执行重定向。2.2 用钩子，不用存根。

---

## 4. 重构后的契约

五个工具，**464 tokens**，零提示词：

| 工具 | 2.2 tokens | 宿主 | 变化与理由 |
| --- | ---: | ---: | --- |
| `ops_read` | 131 | 99 | `files[]` 批量（8→1 请求）；默认 2000 行；40 KB/文件、100 KB/调 |
| `ops_grep` | 113 | 152 | `include`；`output_mode` 三态；`head_limit`；按文件分组 |
| `ops_edit` | 95 | 127 | `old_string`/`new_string`；去掉 `expectedRevision`/`dryRun` |
| `ops_glob` | 64 | 164 | `pattern` 回归 string；路径是文件时直接返回 |
| `ops_write` | 61 | 73 | 去掉 `expectedRevision`/`dryRun` |

行为要点：

- 成功输出不说话：`a.ts (lines 1-3 of 3)` + `N: text`。
- 续读可推导：`[+N lines; offset=K]`；指针折叠给 `fresh:true` 逃生口。
- grep 按文件分组：路径每文件一次。
- 错误一行：`a.ts: AMBIGUOUS — old_string occurs 4 times. Add surrounding text …`
- 语义错误不静默：`{}` / `{files:[]}` / 缺 `content` / 拼错 `contnet` 都返回 `INVALID_ARGUMENT` 并点名。
- 二进制按格式点名；UTF-16 直接读。
- 删除替换机制的危险部分：只保留 deny-only 的 `restrict`，没有就绪性证明、没有装配钩子、没有 `throw`。

### 4.1 参数归一化：宽门窄桌

`normalize.ts` 的规则：

1. 别名映射（`path`/`file`/`filename` → `file_path`；`oldText`/`old_text` → `old_string`；`glob`/`globs` → `include`；`mode`/`shape` → `output_mode`；`limit` → `head_limit`；`start_line`/`end_line` → `offset`/`limit`）；
2. 标量自动包装（`files: "a.ts"` → `[{file_path:"a.ts"}]`）；
3. 唯一未知字符串若像路径，则当作 `file_path`，并**出声**（`[read "fiel_path" as file_path]`）；
4. 无法归一 → 一行 `INVALID_ARGUMENT` + 最小可执行示例。

规则 3 是唯一“猜”的地方，所以它必须出声；其余全部静默。

---

## 5. 实测

### 5.1 固定成本

| 请求数 | 宿主 739 | v1 2 898 | 2.2 464 |
| ---: | ---: | ---: | ---: |
| 10 | 7 390 | 28 980 | 4 640 |
| 50 | 36 950 | 144 900 | 23 200 |
| 200 | 147 800 | 579 600 | 92 800 |

464 可以拆成：结构 260（名字、参数、嵌套数组、`required`、`enum`）+ 描述 204（工具一句话 49、参数说明 155）。地板不是 0，是“每一位都能证明自己不改变动作分布”的位置。

### 5.2 单次调用

| 场景 | 宿主 | v1（含三期修复） | 2.2 |
| --- | ---: | ---: | ---: |
| `read` 40 行 | 712 | 717 | **672** |
| `read` 143 行 | 2 371 | 2 384 | **2 330** |
| `grep` 116 处命中 | 2 207 | 2 073 | **1 709** |
| `glob` 11 个文件 | 51 | — | **50** |
| `edit` 参数体积 | 29 | 79 | **29** |
| 读 8 个小文件 | 512 / **8 请求** | 1 请求 | **191 / 1 请求** |

### 5.3 形状摩擦

`test/friction.mjs` 把先验驱动的调用打给 surface：

| | 次数 |
| --- | ---: |
| 规范形状 | 4 |
| **先验形状，一次通过** | **14** |
| 报错 | 0 |
| 静默空结果 | 0 |
| 结果错误 | 0 |

14 条里包含宿主的单文件 `read`、0.5.x 的 `path` + 标量、`start_line/end_line`、`files` 传字符串、`oldText/newText`、`replaceAll`、`pattern: []`、`glob` 过滤、多 pattern、`grep -i`、`limit`、`mode: files`。

---

## 6. 门禁

1. `test/budget.mjs`：五张 schema 的 `{name, description, parameters}` 用真分词器求和 ≤ **480**（当前 464）。
2. `test/run.mjs`：57 条行为断言；低于宿主 615；无 `dsh-ops` 提示词段落。
3. `test/friction.mjs`：`silent|wrong|threw > 0` 直接 fail。
4. `npm test` 全绿（57/57）；`node test/ab.mjs` 固定工作目录可复现。

### 6.1 2.2.0 安全补丁（历史）

- **读围栏**：credential store（`.ssh`/`.aws`/`.gnupg`/`.docker`/`.kube`/`.password-store`/`id_rsa` 等）拒绝；跨 workspace symlink 拒绝；direct absolute path 仍按宿主 OS-readable 语义。
- **写围栏**：`workspace-write` 按 host policy 的 `workspaceRoot` + `additionalWritableRoots` 限制 `write`/`edit`；写前 `realpath` 最近存在祖先，挡住 `..`、绝对路径、symlink 父目录逃逸；`danger-full-access` 不额外加围栏；没有 policy 时保留 legacy 行为。
- **原子写**：temp + rename，失败清理 temp；单次写上限 **2 MiB**，超限返回 `TOO_LARGE`。
- **单行上限**：一行超过 40 KB 的文件返回 `LINE_TOO_LONG`，不再把整行返回、绕过 `MAX_FILE_BYTES`。
- **grep 缩进**：保留行首缩进，不再 `trim()`。

### 6.2 2.3.0 保真与围栏修正（本次新增）

- **编辑不再静默删除**：`new_string` 缺失返回 `INVALID_ARGUMENT`；显式 `new_string:""` 才删除。
- **编码保真**：`edit` 保留 UTF-8 BOM、UTF-16LE/BE；非法 UTF-8 以 `ENCODING` 拒绝，不再把 U+FFFD 写回文件。只有 `write`（完整替换）默认写 UTF-8。
- **读严搜宽**：`read`/`edit` 保持拒绝非法 UTF-8；`grep` 保留 2.2 的宽容解码（替换字符，ASCII 仍可命中）并在 notes 说明；奇数尾字节 UTF-16 以 `BINARY` 拒绝，不再静默丢字节。
- **换行保真**：字面精确匹配永远优先；只有精确计数为 0 才把 LF 形状的匹配转成文件的 CRLF（反向亦然）。插入的 `new_string` 换行随文件风格；两件事都在回执用 `[line endings: ...]` 明示。
- **观察范围失效**：`edit` 后保留新 revision 供 `STALE` 检测，但清空已见行区间，未读行必须重新返回正文，不能再被 `unchanged` 指针冒充。
- **预算与截断**：100 KB `ops_read` 上限在下发文件前检查，3×40 KB 不再超额；`glob`/`grep` 扫描截断时始终说明，不再把不完整扫描渲染成 `no matches`。
- **路径同一性**：观察键和写/编辑目标使用 canonical path；junction、symlink、Windows 大小写别名共用同一 revision；写链接会改目标而不是替换链接（POSIX file symlink）。
- **围栏按解析后目标判断**：读/写/凭据围栏检查 realpath；`.ssh` junction、`.credentials.yaml`、symlink 父目录逃逸均拒绝；`danger-full-access` 也不能写 credential store。`write` 的 Windows rename 备用路径先移走旧文件并在失败时恢复。
- **更少静默的宽容**：数字字符串、`files` 标量 + 顶层 range、`headLimit` 等别名被接受；夹紧的 offset/limit 与未知键在回执里点名；无效 batch 条目成为逐条 `INVALID_ARGUMENT`。
- **未解决**：`ops_grep` 的 JS `RegExp` 仍在主线程运行，没有超时，病态正则可阻塞（没有在 2.3 中引入 worker/RE2）。

---

## 7. 迁移路线（对上游仓库）

1. **PR-1 度量**：把 242-token 门禁扩展到 `standard`（2 137）与 `catalog`（5 629），基线写进 `docs/wire-budget.json`，改 schema 必须同 diff 改数字。
2. **PR-2 渲染**：grep 按文件分组；成功路径去掉 `[Notice]` 与 `revision=`。
3. **PR-3 契约**：`file_path`/`old_string`/`new_string` 对齐；`pattern` 回归 string；`expectedRevision` 改为观察表推导。
4. **PR-4 归一化**：`normalize.ts` + `INVALID_ARGUMENT` 的语义错误。
5. **PR-5 裁员**：删 `ops_result`、`ops_bash`、`diff`、`stat`；模式行收敛为 1 个。
6. **PR-6 门禁转硬**：wire ≤ 480、prompt = 0、friction gate 进 CI。

---

## 8. 诚实的边界

- **没有 Rust worker**：执行器是 Node `fs`。2.2 有 temp+rename 原子写、2 MiB 上限、写围栏、credential/跨 workspace symlink 读围栏；但没有宿主的 fs-sandbox 完整读围栏、ACL 保真、锁文件协议或沙箱内执行。
- **权限**：`read-only` 拒绝写；`workspace-write` 按 host policy 的 `workspaceRoot` + 显式授权根限制写；`danger-full-access` 不额外加围栏。读只做 credential 和跨 workspace symlink 围栏。
- **grep 是 JS `RegExp`**：没有 ripgrep 的 multiline / PCRE / 大仓扫描性能，也没有病态正则超时；可被同进程 ReDoS 阻塞。
- **没有翻页**：`glob`/`grep` 超过 100 条只报总数与文件数，提示收窄查询。
- **没有测任务完成率**：`friction.mjs` 测“先验调用是否被服务”，不是“任务是否做对”。真正的裁决需要仓库自带 `bench/` 的任务级 A/B。
- **只测了 cl100k**：DeepSeek 分词器不同，绝对值会漂移；相对结论依赖同一分词器。
- **`hideOfficial` 仍是二元选择**：宿主没有“注册但不可见”的别名层；当前是 deny + 钩子重定向，误调用付一次请求。

---

## 9. 复现

```console
cd dsh-ops-v2 && npm install && npm run build
npm test                 # 57 断言
node test/budget.mjs     # 464 / 480
node test/friction.mjs   # 固定成本 + 18 条形状摩擦
node test/ab.mjs         # 三方逐项对比
```
