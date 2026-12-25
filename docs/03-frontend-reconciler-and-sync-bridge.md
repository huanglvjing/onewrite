# 第三卷：前端实体/字段调和器与读水位桥详设（`@onewrite/reconciler` & `@onewrite/react`）

本卷定义前端交互与读水位调和层架构。该层在代码与依赖上与 `@onewrite/core` **完全零耦合**——既可作为独立前端库直接接入任意传统 REST / GraphQL / tRPC / Electron IPC 后端，也可与写侧 `OneWrite` 变更流组合使用。

---

## 一、 核心解决的 6 类前端并发交互问题

1. **大表格同行多字段编辑自冲突**：当后端乐观锁版本号挂在“行/实体”上时，同一用户连续修改同一行的 `title` 与 `note` 两个单元格，或后台 AI 修改了同一行的 `priority` 列，不会引发用户正在编辑的 `note` 单元格误报冲突。
2. **后台刷新吞字**：轮询、WebSocket 推送或 AI 后台高频改库刷新列表快照时，不覆盖用户正在输入尚未落库的草稿，同时同页未编辑的干净单元格即时无闪烁更新。
3. **跨浏览器中文/日韩输入法（IME）合成断词**：兼容 Chromium（Chrome / Electron）与 WebKit（Safari / macOS Tauri `WKWebView`）在 `compositionend` 与 `input` 事件先后顺序上的差异，拼音/假名选词上屏前冻结防抖提交与远端覆写。
4. **受控输入框聚焦期服务端 `trim()` 跳光标**：服务端落库执行规范化改写且输入框仍处于聚焦态时，通过 `deferredCanonical` 状态位将显示值对齐推迟至 `blur()` 失焦瞬间，既防止光标跳向末尾，又不误亮“未保存”脏状态或重复提交。
5. **跨进程“广播早于回执”假冲突与虚拟列表卸载丢草稿**：保存在途期间单调暂存最高版本 `pendingRemote` 识别自身回显；几千行虚拟滚动表格滚出视口卸载组件时，未决草稿、重试与报错状态在外部享元池完整保活。
6. **慢读请求乱序回退（且不引发首屏空缓存报错或热点资源饿死）**：仅拦截比**当前已渲染缓存水位 `cachedSeq`** 更旧的慢查询回退，首屏冷缓存直接接收，高频写入下保持单调前进零活锁。

---

## 二、 同行多字段防自冲突架构（双层实体协调模型）

```mermaid
flowchart TB
  subgraph Store["ReconcilerStore (外部享元池: 干净未编辑单元格 0 状态机实例)"]
    Coord["EntityCoordinator (按 entityKey 聚合, 如 'doc:1')\n• 维护单一共享行基准版本 entityVersion\n• 同一 entityKey 内单通道 FIFO 串行保存队列\n• 前一字段 onSave 返回 newVersion=6 时，同步推进同行其余待发字段的 baseVersion"]
    F1["FieldMachine ('doc:1', 'title')\n独立草稿 localValue / IME / 聚焦态"]
    F2["FieldMachine ('doc:1', 'note')\n独立草稿 localValue / IME / 聚焦态"]
    Coord --> F1
    Coord --> F2
  end
```

1. **同端同行多列连续编辑 —— 实体级单通道串行队列**：
   - 每个字段按 `(entityKey, fieldName)` 寻址（独立单字段默认 `fieldName = "value"`）。
   - 同一 `entityKey` 下的所有字段共享一条串行在途保存通道：当 `title` 正在发送保存（`expectedVersion: 5`）时，同行 `note` 防抖到期后进入 `doc:1` 的串行队列等待（绝不并发发出第二个 `expectedVersion: 5` 请求）；待 `title` 返回 `{ newVersion: 6 }` 瞬间，协调器将同行共享行版本推进至 `6`，随即以 `expectedVersion: 6` 发送 `note` 的 `onSave`。
2. **异端同行异列并发修改 —— 基于字段 `baseValue` 未变的静默快进与自动重基**：
   - **编辑期（E1 脏态收到远端快照）**：后台修改了同行 `priority` 列使行版本升至 `v6`，前端收到 `note` 的最新快照 `(rVal, rVer = 6)`。状态机检测到 `rVer > baseVersion` 且 `isEqual(rVal, baseValue)`（说明服务端未改动 `note` 本列），**静默将 `baseVersion` 快进至 `6`**，保留用户手里的 `localValue` 不变。
   - **在途交叉期（E7 收到结构化冲突）**：若 `note` 请求（`v5`）在网络途中恰好撞上他人修改同行 `priority`（升至 `v6`），服务端返回携带 `{ code: "REVISION_CONFLICT", remoteVersion: 6, remoteValue: "原备注" }` 的错误。状态机发现 `isEqual(remoteValue, prevInflight.sentBaseValue)` 为真，在 `conflictRebaseCount < maxConflictRebases`（默认 `3`）上限内自动将 `baseVersion` 更新为 `6` 并重排入实体队列透明重发；若连续重基达到上限仍撞车（极端高频争用），则落入 `error` 态提示稍后重试（不会伪造同值 `conflict` 弹窗）。

---

## 三、 享元存储池 `ReconcilerStore` 与 E1～E12 状态转移规范

### 1. 分离式订阅表与顶栏摘要引用缓存

1. **`listenersMap` 与 `machinesMap` 分离**：挂载 5,000 个干净单元格时 `machinesMap.size === 0`；无实例时 `getSnapshot` 固定返回静态常量 `null`。
2. **Render 期纯投影零闪烁**：不在 Render 期修改外部 Store；当残留状态机处于逻辑干净态且 `props.serverVersion > machine.baseVersion` 时，渲染层纯函数直接投影 `props.serverValue`，并在 `useEffect` 中推进或回收实例。
3. **顶栏状态摘要（`getSummary` 引用记忆化）**：
   - `store.getSummary(prefix?: string)` 按前缀缓存并返回 `{ dirtyCount, inflightCount, errorCount, conflictCount }`（退避重试等待期亦计入 `inflightCount`）；
   - 仅当 4 个计数值发生整数跃迁时才创建新对象并通知订阅者。在单个输入框内连续敲击 500 个字符并完成自动保存的全周期内，顶栏摘要组件仅发生 **3 次状态跃迁重绘**（首字变脏 `dirty: 0->1`、停手发出请求 `inflight: 0->1`、保存成功归零 `0`，中间 499 次按键零重绘）。
4. **精确实例回收（GC）谓词**：
   $$\text{isDirty} \iff \neg\text{isEqual}(\text{localValue}, \text{baseValue}) \land \neg\text{deferredCanonical}$$
   $$\text{canDispose}(k) \iff \neg\text{isDirty} \land \neg\text{deferredCanonical} \land \neg\text{isFocused} \land \neg\text{isComposing} \land (\text{inflight} = \text{null}) \land \neg\text{isRetrying} \land (\text{error} = \text{null}) \land (\text{conflict} = \text{null}) \land \neg\text{hasListeners}(k)$$

### 2. 单字段状态向量定义

```typescript
/** 与后端零耦合的结构化错误探测契约（按属性结构判定，不使用 instanceof） */
export interface ReconcilerCodedError {
  readonly code?: string;
  readonly status?: number;
  readonly statusCode?: number;
  readonly remoteVersion?: number;
  readonly remoteValue?: unknown;
}

export interface FieldMachineState<TValue> {
  readonly baseValue: TValue;
  readonly baseVersion: number;
  readonly localValue: TValue;
  readonly isDirty: boolean;
  readonly isFocused: boolean;
  readonly isComposing: boolean;
  readonly deferredCanonical: boolean;
  readonly isRetrying: boolean;
  readonly conflictRebaseCount: number;
  readonly validationError: string | null;
  readonly inflight: {
    readonly sentValue: TValue;
    readonly sentBaseValue: TValue;
    readonly expectedVersion: number;
    readonly clientMutationId: string;
  } | null;
  readonly pendingRemote: { readonly value: TValue; readonly version: number } | null;
  readonly conflict: {
    readonly baseValue: TValue;
    readonly localValue: TValue;
    readonly remoteValue: TValue;
    readonly remoteVersion: number;
  } | null;
  readonly error: { readonly cause: unknown; readonly attempts: number } | null;
}
```

### 3. E1～E12 状态转移表

| 事件 | 前置条件 | 状态转移与副作用 |
| :--- | :--- | :--- |
| **E1. 服务端快照 `(rVal, rVer)`** | `rVer < baseVersion` | 旧版本乱序快照，直接忽略。 |
| **E1. 服务端快照 `(rVal, rVer)`** | `inflight !== null` | 仅当 `rVer >= baseVersion && (pendingRemote === null \|\| rVer >= pendingRemote.version)` 时更新 `pendingRemote = { value: rVal, version: rVer }`。 |
| **E1. 服务端快照 `(rVal, rVer)`** | `inflight === null && !isDirty` | • 若 `deferredCanonical && rVer === baseVersion && isEqual(rVal, baseValue)`：保持聚焦显示值 `localValue` 不变。<br>• 否则取消退避定时器，推进 `baseValue = rVal; localValue = rVal; baseVersion = rVer; deferredCanonical = false; conflictRebaseCount = 0`，检查 GC。 |
| **E1. 服务端快照 `(rVal, rVer)`** | `inflight === null && isDirty` | • **同行邻列升版快进**：若 `rVer > baseVersion && isEqual(rVal, baseValue)`，静默推进 `baseVersion = rVer`（保留 `localValue` 与当前防抖计时器不变）。<br>• **巧合同值消解**：若 `isEqual(rVal, localValue)`，转为干净态（`baseValue = rVal; baseVersion = rVer; conflict = null`），取消防抖与重试。<br>• **同列真冲突**：若 `rVer > baseVersion && !isEqual(rVal, baseValue) && !isEqual(rVal, localValue)`，取消重试并按 `conflictStrategy` 记录 `conflict` 暂停自动发送。 |
| **E2. `compositionStart()`** | 任意 | `isComposing = true`，同步取消防抖计时器与挂起的退避重试计时器（`isRetrying = false`）。 |
| **E3. `edit(nextVal)`** | 任意 | 取消退避重试计时器并重置 `retryAttempts = 0; isRetrying = false; conflictRebaseCount = 0`；置 `localValue = nextVal; deferredCanonical = false; error = null`。若 `conflict !== null`：策略为 `"rebase-on-edit"` 时重基至 `conflict.remoteVersion` 并清 `conflict`；策略为 `"keep-local-and-flag"` 时更新 `conflict.localValue = nextVal`。若 `!isComposing && conflict === null`，`!isEqual(nextVal, baseValue)` 则重置防抖，相等则取消防抖。 |
| **E4. `compositionEnd(currentInputVal)`** | `isComposing === true` | `isComposing = false`，以当前输入框完整文本 `currentInputVal` 执行 **E3**。 |
| **E5. 防抖到期或 `flush()`** | `!isComposing && inflight === null && conflict === null && isDirty` | 若同 `entityKey` 有兄弟字段正在保存在途，进入实体串行队列等待；轮到本字段出队时读取该实体最新 `baseVersion`，若本地 `validate` 通过则锁定 `inflight = { sentValue: localValue, sentBaseValue: baseValue, expectedVersion: baseVersion, clientMutationId }` 调用 `onSave`。 |
| **E6. `onSave` 成功 `{ newVersion, savedValue }`** | `inflight !== null` | 1. 设 `sentVal = inflight.sentValue`，`canonicalVal = savedValue !== undefined ? savedValue : sentVal`，`userTypedMore = !isEqual(localValue, sentVal)`。<br>2. 清空 `inflight = null; error = null; isRetrying = false; retryAttempts = 0; conflictRebaseCount = 0`，同步推进同 `entityKey` 协调器的共享行版本至 `newVersion`。<br>3. 结算并清空 `pendingRemote`：若 `pendingRemote?.version === newVersion && !isEqual(pendingRemote.value, canonicalVal)`，令 `canonicalVal = pendingRemote.value`。<br>4. 置 `baseValue = canonicalVal; baseVersion = newVersion`；若 `!userTypedMore`：非聚焦或值相等时置 `localValue = canonicalVal; deferredCanonical = false`；聚焦且值不等时保持 `localValue` 不变并置 `deferredCanonical = true`。<br>5. 若 `pendingRemote && pendingRemote.version > newVersion`，按 **E1** 重放；否则唤醒实体队列下一待发字段，空闲则检查 GC。 |
| **E7. `onSave` 失败 `err`** | `inflight !== null` | 取出 `prevInflight = inflight` 并置 `inflight = null`：<br>1. **携带远端快照的版本冲突**（`err.code === "REVISION_CONFLICT"` 且 `typeof err.remoteVersion === "number"` 且 `"remoteValue" in err`）：<br>   • 若 `isEqual(err.remoteValue as TValue, prevInflight.sentBaseValue)`：当 `conflictRebaseCount < maxConflictRebases` 时推进 `baseVersion = err.remoteVersion; conflictRebaseCount++` 并立即重排入实体队列透明重发；**当已达到 `maxConflictRebases` 上限时，不伪造同值 `conflict`，而是置 `isRetrying = false; error = { cause: err, attempts: conflictRebaseCount }` 并唤醒实体队列下一字段**。<br>   • 若 `isEqual(err.remoteValue as TValue, localValue)`：直接消解为干净态 `baseValue = err.remoteValue; baseVersion = err.remoteVersion`。<br>   • 否则转入真冲突 `conflict = { baseValue: prevInflight.sentBaseValue, localValue, remoteValue: err.remoteValue as TValue, remoteVersion: err.remoteVersion }` 并唤醒实体队列下一字段。<br>2. **无快照的传统 `409` 或常规 4xx 错误**：默认 `isRetryableError` 同时识别 `code` 与 HTTP `status / statusCode`（`400..499` 除 `408 / 429` 外一律判定为不可重试确定性错误）；因此传统后端返回无 `code` 与无 `remoteValue` 的裸 `409 / 403 / 400` 时立即 `0` 重试置 `isRetrying = false; error = { cause: err, attempts }` 并唤醒队列下一字段；仅在可重试瞬态错误（如 `503` / 网络断连 / `429`）且未达 `maxRetries` 时置 `isRetrying = true` 启动指数退避。 |
| **E8. `acceptRemote()`** | `conflict !== null` | 采用 `conflict.remoteValue / remoteVersion` 覆盖本地草稿并清空 `conflict` 与 `error`，检查 GC。 |
| **E9. `forceOverwrite()`** | `conflict !== null` | 将 `baseValue / baseVersion` 重基至 `conflict.remoteValue / remoteVersion`，清 `conflict`，立即触发 **E5**。 |
| **E10. `resolveConflict(val)`** | `conflict !== null` | 重基至 `conflict.remoteValue / remoteVersion` 并设 `localValue = val; conflict = null`，若 `isDirty` 立即触发 **E5**。 |
| **E11. `focus()`** | 任意 | `isFocused = true`。 |
| **E12. `blur()`** | 任意 | `isFocused = false`；若 `deferredCanonical === true`，执行 `localValue = baseValue; deferredCanonical = false`；若 `flushOnBlur && isDirty` 触发 **E5**，否则检查 GC。 |

### 4. `@onewrite/react` DOM 绑定契约与跨浏览器 IME 事件序兼容

- **Chromium（Chrome / Edge / Electron）**：合成期触发 `change/input` ──▶ 选词完成最后触发 `compositionend`（其后不再触发 `change`）。
- **WebKit（Safari / macOS Tauri `WKWebView`）**：选词时先触发 `compositionend` ──▶ 紧接着在同一事件轮次触发最终 `change/input`。

`useSyncedField` 的 `inputProps` 统一读取 `e.currentTarget.value` 完整字符串，在两种浏览器事件序下均收敛到相同草稿值与单次防抖定时器：

```typescript
import type { ChangeEvent, CompositionEvent, FocusEvent } from "react";

export interface SaveFieldResult<TValue> {
  readonly newVersion: number;
  readonly savedValue?: TValue;
}

export interface UseSyncedFieldOptions<TValue> {
  readonly entityKey: string;
  readonly fieldName?: string;
  readonly serverValue: TValue;
  readonly serverVersion: number;
  readonly onSave: (params: {
    readonly value: TValue;
    readonly expectedVersion: number;
    readonly clientMutationId: string;
  }) => Promise<SaveFieldResult<TValue>>;
  readonly isEqual?: (a: TValue, b: TValue) => boolean;
  readonly validate?: (value: TValue) => string | null;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly flushOnBlur?: boolean;
  readonly conflictStrategy?: "keep-local-and-flag" | "rebase-on-edit";
  readonly isRetryableError?: (error: unknown) => boolean;
}

export interface NativeTextControlProps {
  readonly value: string;
  readonly onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  readonly onCompositionStart: (e: CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  readonly onCompositionEnd: (e: CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  readonly onFocus: (e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  readonly onBlur: (e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
}

export interface UseSyncedFieldResult<TValue> {
  readonly value: TValue;
  readonly isDirty: boolean;
  readonly isSaving: boolean;
  readonly validationError: string | null;
  readonly conflict: FieldMachineState<TValue>["conflict"];
  readonly error: FieldMachineState<TValue>["error"];
  readonly inputProps: TValue extends string ? NativeTextControlProps : undefined;
  readonly setValue: (nextValue: TValue) => void;
  readonly flush: () => Promise<void>;
  readonly acceptRemote: () => void;
  readonly forceOverwrite: () => Promise<void>;
  readonly resolveConflict: (mergedValue: TValue) => Promise<void>;
}
```

---

## 四、 读水位单调防回退（`WatermarkTracker`）与同步采样前提

1. **首屏冷缓存必返回**：当本地无缓存快照（`cachedEntry === undefined`）时，无条件采纳并返回 `envelope.data`（记录 `cachedSeq = envelope.seq`），若 `envelope.seq < invalidatedAtSeq` 仅触发 1 次后台静默重查，绝不向 TanStack Query v5 返回 `undefined`。
2. **热缓存对比已渲染水位 `cachedSeq`**：只要 `envelope.seq >= cachedEntry.seq` 即采纳新数据并推进 `cachedEntry.seq`（防止高频热点资源被持续丢弃饿死），仅在 `envelope.seq < cachedEntry.seq` 时静默拦截回退旧包并返回 `cachedEntry.data`。
3. **同步采样精确性前提说明**：在首版写侧（单线程同步 SQLite + 同步 `ow.readEnvelope(syncReadFn)`）下，`seq` 采样与数据库快照读取在同一 JS 事件循环回合内原子完成，不会穿插任何 `COMMIT`，因此相等条件 `envelope.seq === cachedEntry.seq` 对应严格同一版本的数据快照。（注：未来 v1.1 若扩展至异步多连接数据库，`seq` 仅代表读取发起前的下界，相同 `seq` 标签下可能包含并发提交的新数据，届时行级最终新旧以实体自身的 `entityVersion` 为准。）

---

## 五、 后端接口需满足的分级最小协议（供存量传统后端对照接入）

`@onewrite/reconciler` 支持在**不改造后端架构**的前提下按后端现有能力分级启用特性：

| 接入等级 | 后端接口需提供的数据 | 前端解锁的能力范围 |
| :--- | :--- | :--- |
| **L1：零版本基础接入**<br>（任意存量 REST / GraphQL 接口） | 接收 `{ value }` 保存成功即可（前端传固定 `serverVersion = 0`，`onSave` 返回 `{ newVersion: 0 }`） | 获得**脏草稿防轮询/推送吞字、跨浏览器中文 IME 保护、`deferredCanonical` 聚焦防跳光标、防抖单通道串行、5,000 格享元池与虚拟滚动卸载保活**。 |
| **L2：行级乐观锁接入**<br>（带 `version` 列的常规 CRUD 接口） | 写接口校验 `expectedVersion` 并在成功时返回 `{ newVersion }`；冲突时返回普通 HTTP `409` | 在 L1 基础上，解锁**同一客户端连续编辑同行多个单元格的 `EntityCoordinator` 串行版本接力（零自冲突）**，以及列表刷新时邻列升版的 E1 静默版本快进（普通无载荷 `409` 安全落入 `error` 态提示刷新）。 |
| **L3：结构化冲突快照接入**<br>（OneWrite 后端或增强型 `409` 接口） | 在 L2 基础上，当版本冲突时错误体附带 `{ code: "REVISION_CONFLICT", remoteVersion: number, remoteValue: TValue }` | 在 L2 基础上，进一步解锁 **E7 网络在途撞上他人修改同行另一列时的零弹窗自动重基重发**，以及同列真冲突时的三向对比（`base / local / remote`）解锁面板。 |
