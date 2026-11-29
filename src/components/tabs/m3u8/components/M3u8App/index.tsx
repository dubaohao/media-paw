// @ts-nocheck
/**
 * M3U8 下载页主容器（下载管理器式布局：列表 + 卡片原地展开）
 * 迁移自 m3u8.html 的整体结构与 js/m3u8.js 的 init 流程
 *
 * 页面结构：
 * - 无任务 → 自定义 URL 输入表单
 * - 任务列表视图（唯一视图）：
 *   - 顶部：状态筛选 chips + 「全部停止」（有进行中任务时显示）
 *   - 每任务一张卡片：状态徽章 / 文件名 / 进度条 / 分片数 / 关闭
 *   - 点击卡片原地展开详情（信息卡 / 密钥 / 进度网格 / 操作按钮），再点收起
 */
import React, { useState } from "react";
import { i18n, G } from "~lib/init";
import { useM3u8Store } from "~components/tabs/m3u8/store";
import { byteToSize } from "~lib/function";
import { M3u8CustomForm } from "./components/M3u8CustomForm";
import { AesDecryptorPanel } from "./components/AesDecryptorPanel";
import { M3u8DownloadList } from "./components/M3u8DownloadList";
import { M3u8Tools } from "./components/M3u8Tools";
import { InlinePreview } from "~components/shared/InlinePreview";

/** 任务状态筛选键（排队中与下载中拆开，便于直观看到哪些任务还没轮到；失败任务并入下载中） */
type TaskFilter = "all" | "downloading" | "queued" | "idle" | "complete";

/**
 * 任务的展示状态（徽章文案 + 样式类）
 * downloading/merging 共用蓝色脉冲样式；idle/parsing/parsed 归为等待/加载
 */
function taskStateInfo(state: string, hasPlaylist: boolean) {
  switch (state) {
    case "downloading":
      return { cls: "downloading", text: i18n.downloadingShort };
    case "merging":
      return { cls: "downloading", text: i18n.merging };
    case "queued":
      return { cls: "", text: i18n.queued };
    case "paused":
      return { cls: "paused", text: i18n.paused };
    case "complete":
      return { cls: "complete", text: i18n.downloadComplete };
    case "unconfirmed":
      // 已提交 FFmpeg 但超时未收到回执：结果待用户确认
      return { cls: "unconfirmed", text: "待确认" };
    case "error":
      return { cls: "error", text: i18n.downloadFailed };
    default:
      // idle（已停止/持久化恢复的任务）→ 等待重新开始；其余无解析结果的状态视为解析中
      if (state === "idle") { return { cls: "", text: i18n.waitDownload }; }
      return hasPlaylist
        ? { cls: "", text: i18n.waitDownload }
        : { cls: "", text: i18n.loading };
  }
}

/**
 * 格式化任务创建时间：当年显示 MM-DD HH:mm:ss，跨年显示 YYYY-MM-DD HH:mm:ss
 * （卡片上展示，便于判断任务先后顺序）
 */
function formatCreatedAt(ts?: number): string {
  if (!ts) { return ""; }
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = d.getFullYear() === new Date().getFullYear()
    ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 任务在筛选维度上的归属：下载中含「下载中/解析中/暂停/合并中/失败」——
 *  合并与下载共用同一个并发队列，统一在「下载中」里按状态徽章区分 */
function matchFilter(state: string, filter: TaskFilter): boolean {
  switch (filter) {
    case "downloading":
      return state === "downloading" ||
        state === "paused" ||
        state === "parsing" ||
        state === "merging" ||
        state === "unconfirmed" ||
        state === "error";
    case "queued":
      return state === "queued";
    case "idle":
      // idle=未开始/已停止/刷新后恢复；parsed=已解析但还没开始下载（徽章同样显示「等待下载」）
      return state === "idle" || state === "parsed";
    case "complete":
      return state === "complete";
    default:
      return true;
  }
}

/**
 * 计算列表展示顺序
 * - 下载完成：按结束时间倒序（最近收尾的在前），缺结束时间的旧记录回退到创建时间
 * - 下载中：失败任务置顶（按失败时间倒序），其余保持「新任务在上」
 * - 其他：保持「新任务在上」（加入顺序倒序）
 */
function sortTasksForDisplay<T extends { state: string; createdAt: number; finishedAt?: number }>(
  list: T[],
  filter: TaskFilter
): T[] {
  if (filter === "complete") {
    return [...list].sort(
      (a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt)
    );
  }
  if (filter === "downloading") {
    // 失败任务混在下载中里：置顶按失败时间排序，避免被新任务压到列表底部
    const failed = list
      .filter(t => t.state === "error")
      .sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt));
    const rest = list.filter(t => t.state !== "error").reverse();
    return [...failed, ...rest];
  }
  return [...list].reverse();
}

/**
 * 展开的任务详情区：读 activeTask 派生值渲染（详情组件仅感知 activeTask，
 * 因此仅当该卡片对应的任务处于展开态时挂载）
 */
function TaskDetail() {
  // sourceUrl/sourcePageUrl：缓冲/清单释放后仍保留的留档地址
  const { downloadState, playlist, tips, sourceUrl, sourcePageUrl } =
    useM3u8Store();

  // 解析中
  if (downloadState === "parsing" || (downloadState === "parsed" && !playlist)) {
    return (
      <div className="taskDetail">
        <div className="optionBox taskDetailLoading">{i18n.loading}</div>
      </div>
    );
  }
  // 失败：
  // - 下载阶段失败（清单仍在）：保留信息卡、分片进度和底部操作栏，
  //   已下载的分片仍可「重下失败项」或「跳过失败并合并」
  // - 解析阶段失败（无清单）：没有分片可操作，只展示真实失败原因
  if (downloadState === "error") {
    if (playlist) {
      return (
        <div className="taskDetail">
          <div className="taskDetailScroll">
            <div className="optionBox">
              {/* 真实失败原因（分片失败数 / 保存失败 / 无进度中止等） */}
              <div className="error">{tips || i18n.downloadFailed}</div>
              <div className="infoCard">
                <div className="infoRow">
                  <span className="infoLabel">{i18n.m3u8Url}</span>
                  <div className="infoValue">
                    <a
                      id="m3u8_url"
                      href={playlist?.url || sourceUrl}
                      target="_blank"
                      rel="noreferrer"
                      title={playlist?.url || sourceUrl}
                    >
                      {playlist?.url || sourceUrl}
                    </a>
                  </div>
                </div>
                {sourcePageUrl && (
                  <div className="infoRow">
                    <span className="infoLabel">来源网页</span>
                    <div className="infoValue">
                      <a
                        href={sourcePageUrl}
                        target="_blank"
                        rel="noreferrer"
                        title={sourcePageUrl}
                      >
                        {sourcePageUrl}
                      </a>
                    </div>
                  </div>
                )}
              </div>
              {/* 分片进度：红色为失败分片，便于判断是否还有可合并的数据 */}
              <M3u8DownloadList />
            </div>
          </div>
          <div className="taskDetailFooter">
            <M3u8Tools />
          </div>
        </div>
      );
    }
    return (
      <div className="taskDetail">
        <div className="optionBox">
          {/* 解析失败没有分片数据，展示真实错误原因（无则回退通用文案） */}
          <div className="error">{tips || i18n.m3u8Error}</div>
          {/* 失败也保留留档地址，便于回到原网页重新抓取 */}
          {sourceUrl && (
            <div className="infoRow">
              <span className="infoLabel">{i18n.m3u8Url}</span>
              <div className="infoValue">
                <a href={sourceUrl} target="_blank" rel="noreferrer" title={sourceUrl}>
                  {sourceUrl}
                </a>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }
  // 已解析：信息卡 + 密钥详情 + 进度区（可滚动）+ 固定在底部的操作按钮
  return (
    <div className="taskDetail">
      {/* 可滚动的详情内容区：操作按钮不在这里，避免被滚走 */}
      <div className="taskDetailScroll">
      <div className="optionBox">
        {/* 信息卡：下载地址 + 密钥状态（未加密也展示） */}
        <div className="infoCard">
          <div className="infoRow">
            <span className="infoLabel">{i18n.m3u8Url}</span>
            <div className="infoValue">
              {/* 清单未恢复时回退到任务留档的视频地址，保证始终可见、可打开 */}
              <a
                id="m3u8_url"
                href={playlist?.url || sourceUrl}
                target="_blank"
                rel="noreferrer"
                title={playlist?.url || sourceUrl}
              >
                {playlist?.url || sourceUrl}
              </a>
              {playlist?.live && <b>（{i18n.liveHLS}）</b>}
            </div>
          </div>
          {/* 来源网页留档：重开任务后仍可回到视频所在页面重新抓取 */}
          {sourcePageUrl && (
            <div className="infoRow">
              <span className="infoLabel">来源网页</span>
              <div className="infoValue">
                <a
                  href={sourcePageUrl}
                  target="_blank"
                  rel="noreferrer"
                  title={sourcePageUrl}
                >
                  {sourcePageUrl}
                </a>
              </div>
            </div>
          )}
          <div className="infoRow">
            <span className="infoLabel">{i18n.secretKey}</span>
            <div className="infoValue">
              {playlist?.isEncrypted ? i18n.encryptedHLS : i18n.notEncrypted}
            </div>
          </div>
        </div>

        {/* 密钥详情（AES 加密时展示：算法/Hex/Base64/IV + 自定义 key/IV） */}
        {playlist?.isEncrypted && <AesDecryptorPanel />}

        {/* 提示信息（密钥下载失败等） */}
        {tips && (
          <div className="block" id="tips">
            {tips}
          </div>
        )}

        {/* 进度区：四项指标（数量/大小/时长/百分比）+ 分片网格 + 查看所有切片 */}
        <M3u8DownloadList />
      </div>
      </div>
      {/* 固定操作栏：合并下载 / 重下失败项 / 跳过失败并合并 / 发送到 FFmpeg，始终可见 */}
      <div className="taskDetailFooter">
        <M3u8Tools />
      </div>
    </div>
  );
}

/** 任务卡片：状态徽章 + 文件名 + 进度条 + 分片数；点击原地展开/收起详情 */
function TaskCard({ task, expanded, showUnsaved }: { task: any; expanded: boolean; showUnsaved?: boolean }) {
  const { setActiveTaskId, closeTask, togglePauseTask, retryTask, forceRetryTask, restartTask, startTask, cancelTask, fileCheck, checkTaskFile, unsavedIds } = useM3u8Store();
  // 预览不自动播放：展开后视频停在首帧，由用户点播放器控件手动播（折叠时 InlinePreview 内部会暂停）
  const name =
    task.options.customFilename ||
    task.fileName ||
    task.title ||
    task.url;
  const info = taskStateInfo(task.state, !!task.playlist);
  const active = task.state === "downloading" || task.state === "merging";
  /** 可暂停/继续的状态 */
  const pausable = task.state === "downloading" || task.state === "paused";
  /** 可手动开始的状态：等待下载 / 已解析未开始（有清单直接下载，无清单重新解析） */
  // 只有还持有已解析清单的任务才显示「开始」：刷新/关页恢复的任务缓冲已丢失，
  // 继续也只会重新解析，直接交给「从头重试」，避免给出可以续传的错觉
  const startable = (task.state === "idle" || task.state === "parsed") && !!task.playlist?.fragments?.length;
  return (
    <div
      className={`taskCard ${task.state} ${expanded ? "expanded" : ""}`}
      onClick={() => setActiveTaskId(expanded ? null : task.id)}
    >
      <div className="taskCardHead">
        {/* 状态徽章：点色 + 文案 */}
        <span className={`taskBadge ${info.cls}`}>
          <span className={`taskDot ${info.cls}`} />
          {info.text}
        </span>
        {/* 头部操作区：暂停/继续、开始、从头重试、失败重试（× 左侧，收起态直接可用） */}
        <div className="taskCardOps">
          {pausable && (
            <button
              className={`taskMiniBtn ${task.state === "paused" ? "resume" : ""}`}
              title={task.state === "paused" ? i18n.resumeDownload : i18n.pauseDownload}
              onClick={e => {
                e.stopPropagation();
                togglePauseTask(task.id);
              }}
            >
              {task.state === "paused" ? "▶" : "⏸"}
            </button>
          )}
          {/* 排队中：取消排队（回到等待下载），不删任务 */}
          {task.state === "queued" && (
            <button
              className="taskMiniBtn"
              title={i18n.cancelQueuedOne || "取消排队"}
              onClick={e => {
                e.stopPropagation();
                cancelTask(task.id);
              }}
            >
              ■
            </button>
          )}
          {/* 等待下载/已解析：直接开始下载（有清单无需重新解析，无清单内部自动重新解析） */}
          {startable && (
            <button
              className="taskMiniBtn resume"
              title={task.playlist?.fragments?.length ? "开始下载" : "开始下载（需重新解析）"}
              onClick={e => {
                e.stopPropagation();
                startTask(task.id);
              }}
            >
              ▶
            </button>
          )}
          {/* 已完成：手动检测文件是否真实保存（按 downloadId 或文件名匹配） */}
          {task.state === "complete" && (
            <button
              className="taskMiniBtn check"
              title="检测文件是否已真实保存"
              onClick={e => {
                e.stopPropagation();
                checkTaskFile(task.id);
              }}
            >
              检
            </button>
          )}
          {/* 重试下载：所有状态都提供（成功/失败/下载中等），保证随时可以重新下载 */}
          {task.state === "error" ? (
            <>
            {/* 失败任务：先检测文件是否已存在（存在就直接标完成），否则重新解析清单从头下载 */}
            <button
              className="taskMiniBtn resume"
              title="重试：先检测文件是否已下载过，已存在则直接标记完成；否则重新解析并从头下载"
              onClick={e => {
                e.stopPropagation();
                retryTask(task.id);
              }}
            >
              ↻
            </button>
            {/* 强制重试：删除该任务的所有缓存数据（分片缓冲/密钥/进度），
                跳过「文件已存在」检测（避免误判直接标完成），重新解析后加入下载/排队 */}
            <button
              className="taskMiniBtn restart"
              title="强制重试：删除所有缓存数据，不检测文件是否已存在，重新解析并加入下载队列"
              onClick={e => {
                e.stopPropagation();
                // 危险操作：清空全部缓存且跳过文件检测，需二次确认
                if (confirm("强制重新下载？将删除该任务的所有缓存数据（已下载分片、密钥、进度），不检测文件是否已存在，直接重新解析并加入下载队列（无并发空位时排队）。")) {
                  forceRetryTask(task.id);
                }
              }}
            >
              ⚡
            </button>
            </>
          ) : (
            /* 其他状态（含已完成）：中止当前下载、清空进度后重新解析并自动下载 */
            <button
              className="taskMiniBtn restart"
              title={task.state === "complete"
                ? "重新下载（从头解析并下载）"
                : "从头重试（清空进度重新解析并下载）"}
              onClick={e => {
                e.stopPropagation();
                restartTask(task.id);
              }}
            >
              ↺
            </button>
          )}
          {/* 关闭任务 */}
          <button
            className="taskChipClose"
            title={i18n.close}
            onClick={e => {
              e.stopPropagation();
              // 危险操作：关闭会释放下载进度与缓冲并删除任务记录，需二次确认
              if (confirm("关闭这个任务？已下载的进度和缓冲会被释放，任务记录也会删除。")) {
                closeTask(task.id);
              }
            }}
          >
            ×
          </button>
        </div>
      </div>
      {/* 文件名 */}
      <div className="taskCardName" title={name}>
        {name || task.id}
      </div>
      {/* 进度条：按状态着色（下载中蓝 / 完成绿 / 失败红） */}
      <div className="taskCardBar">
        <div
          className="taskCardBarFill"
          style={{ width: `${task.progress.percent}%` }}
        />
      </div>
      {/* 汇总行：百分比 + 分片数 + 已下载大小 + 失败信息 + 创建时间 */}
      <div className="taskCardMeta">
        <span className="taskCardPct">{task.progress.percent}%</span>
        {task.progress.total > 0 ? (
          <span>
            {task.progress.success}/{task.progress.total} {i18n.slices}
          </span>
        ) : task.state === "error" ? (
          // 没有任何分片就失败了：说明卡在解析阶段，明确写出来而不是显示空白
          <span>未获取到分片</span>
        ) : null}
        {task.progress.buffersize > 0 && (
          <span>{byteToSize(task.progress.buffersize)}</span>
        )}
        {task.state === "error" && task.tips && (
          <span className="taskCardErr" title={task.tips}>
            {task.tips}
          </span>
        )}
        {/* 创建时间：右对齐，便于快速判断任务先后顺序 */}
        {task.createdAt > 0 && (
          <span
            className="taskCardTime"
            title={`${i18n.createdAt || "创建时间"}：${formatCreatedAt(task.createdAt)}`}
          >
            {formatCreatedAt(task.createdAt)}
          </span>
        )}
        {/* 结束时间：完成/失败才展示，便于看出任务是什么时候收尾的 */}
        {task.finishedAt > 0 && (task.state === "complete" || task.state === "error") && (
          <span
            className="taskCardTime"
            style={{ marginLeft: 6 }}
            title={`${task.state === "error"
              ? (i18n.failedAt || "失败时间")
              : (i18n.finishedAt || "完成时间")}：${formatCreatedAt(task.finishedAt)}`}
          >
            {task.state === "error" ? (i18n.failedShort || "失败") : (i18n.finishedShort || "完成")}
            {" "}{formatCreatedAt(task.finishedAt)}
          </span>
        )}
        {/* 文件检测结果：手动点「检」后展示 */}
        {task.state === "complete" && fileCheck[task.id] && (
          <span
            style={{
              marginLeft: 6,
              color: fileCheck[task.id].result === "ok"
                ? "#22c55e"
                : fileCheck[task.id].result === "missing"
                  ? "var(--text-error-color, #ef4444)"
                  : "#f59e0b"
            }}
            title={fileCheck[task.id].result === "ok"
              ? "检测通过：文件已存在于下载记录"
              : fileCheck[task.id].result === "missing"
                ? "检测未通过：下载记录中没有完整文件，可能未保存成功"
                : "无法确认：没有可校验的下载记录（可能已被浏览器清理）"}
          >
            {fileCheck[task.id].result === "ok"
              ? "✓ 文件存在"
              : fileCheck[task.id].result === "missing"
                ? "✗ 文件不存在"
                : "? 无法确认"}
          </span>
        )}
        {/* 检测未通过/无法确认：直接提供重试下载入口，点击清空进度重新下载 */}
        {task.state === "complete" && fileCheck[task.id] && fileCheck[task.id].result !== "ok" && (
          <button
            className="taskMiniBtn restart"
            style={{ marginLeft: 6 }}
            title="重新下载这个视频（会清空当前进度重新解析并下载）"
            onClick={e => {
              e.stopPropagation();
              if (confirm("重新下载这个视频？会清空当前任务的进度重新解析并下载。")) {
                restartTask(task.id);
              }
            }}
          >
            重试
          </button>
        )}
        {/* 未保存提示：超出本地存储上限或写入失败，刷新/重开后会丢失 */}
        {showUnsaved && unsavedIds[task.id] && (
          <span
            style={{ marginLeft: 6, color: "#f59e0b" }}
            title="超出本地存储上限或写入失败，刷新/重开页面后这条任务记录会丢失"
          >
            未保存
          </span>
        )}
      </div>
      {active && <span className="taskCardPulse" />}
      {/* 原地展开的详情区（阻断点击冒泡：内部交互不触发卡片收起）
          左右分栏：左侧视频预览，右侧信息/进度矩阵/操作按钮；两栏固定高度，内部滚动 */}
      {expanded && (
        <div className="taskCardDetail" onClick={e => e.stopPropagation()}>
          <div className="taskDetailSplit">
            {/* 左：原始 m3u8 在线预览（复用侧边栏 InlinePreview，hls.js 播放，默认暂停） */}
            <div className="taskPreviewPane">
              <InlinePreview
                data={{
                  url: task.url,
                  requestHeaders: task.requestHeaders,
                  ext: "m3u8"
                } as any}
                active={expanded}
              />
            </div>
            {/* 右：信息卡 + 密钥 + 进度矩阵 + 操作按钮 */}
            <div className="taskProgressPane">
              <TaskDetail />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 任务列表视图：「+」手动添加 + 状态筛选 chips + 「全部停止」 + 任务卡片（新任务在上） */
function TaskListView() {
  const {
    tasks, activeTaskId, stopAllDownload, closeAllTasks, syncTasks,
    maxParallelTasks, setMaxParallelTasks,
    threadCount, setThreadCount,
    retryAllFailed, forceMergeAllFailed, startAllIdle,
    cancelQueuedTasks, cancelActiveTasks,
    pauseAllActive, clearCompletedTasks, checkAllCompleted, unsavedIds, fileCheck, restartTask
  } = useM3u8Store();
  const [filter, setFilter] = useState<TaskFilter>("all");
  /** 「下载完成」下只看检测异常（文件不存在/无法确认） */
  const [onlyBad, setOnlyBad] = useState(false);
  /** 手动解析表单展开态（右上角「+」切换） */
  const [showForm, setShowForm] = useState(false);
  /** 同步中标记（防连点） */
  const [syncing, setSyncing] = useState(false);
  /** 页面内轻提示（检测/批量操作的结果反馈），几秒后自动消失 */
  const [toast, setToast] = useState("");
  const toastTimer = React.useRef<number | null>(null);
  /** 显示一条轻提示 */
  const showToast = (text: string) => {
    setToast(text);
    if (toastTimer.current) { clearTimeout(toastTimer.current); }
    toastTimer.current = window.setTimeout(() => setToast(""), 5000);
  };
  /** 并发设置弹窗展开态 */
  const [showConcurrency, setShowConcurrency] = useState(false);
  /** 并发设置弹窗内的草稿值（保存后才写回 store） */
  const [draftTasks, setDraftTasks] = useState(maxParallelTasks);
  const [draftThreads, setDraftThreads] = useState(threadCount);

  /** 打开并发设置弹窗：以当前生效值作为草稿 */
  const openConcurrency = () => {
    setDraftTasks(maxParallelTasks);
    setDraftThreads(threadCount);
    setShowConcurrency(true);
  };

  /** 保存并发设置：直接生效（写入设置项，进行中任务同步调整） */
  const saveConcurrency = () => {
    setMaxParallelTasks(draftTasks);
    setThreadCount(draftThreads);
    setShowConcurrency(false);
  };

  /** 手动同步：从 background 补齐未关联任务的嗅探记录 */
  const handleSync = async () => {
    if (syncing) { return; }
    setSyncing(true);
    try {
      await syncTasks();
    } finally {
      setSyncing(false);
    }
  };

  // 有新任务加入（手动解析提交/侧边栏追加）后自动收起表单
  React.useEffect(() => {
    if (tasks.length > 0) {
      setShowForm(false);
    }
  }, [tasks.length]);

  /** 存在进行中/排队中任务时显示「全部停止」 */
  const hasRunning = tasks.some(
    t => t.state === "downloading" || t.state === "merging" || t.state === "queued"
  );

  /**
   * 各状态任务数（筛选 chip 上的计数徽标；各分类相加必须等于「全部」）
   * active：真正在下/在等的任务；error：失败任务（展示归入「下载中」，但批量操作需单独计数）
   */
  const counts = tasks.reduce(
    (acc, t) => {
      if (t.state === "error") {
        acc.error++;
        acc.downloading++;
      } else if (matchFilter(t.state, "downloading")) {
        acc.downloading++;
        // active 只统计真正在跑/在解析的任务，待确认、失败不算（否则批量暂停/取消按钮会误显示）；
        // 合并中也不计入，避免「全部暂停 / 全部取消下载」对无法暂停的合并任务误操作
        if (t.state === "downloading" || t.state === "paused" || t.state === "parsing") {
          acc.active++;
        }
        // 合并中单独计数：在「下载中」分类下用蓝色徽标提示「其中几个在合并」
        if (t.state === "merging") { acc.merging++; }
      } else if (t.state === "queued") { acc.queued++; }
      else if (matchFilter(t.state, "idle")) { acc.idle++; }
      else if (t.state === "complete") { acc.complete++; }
      return acc;
    },
    { active: 0, downloading: 0, merging: 0, queued: 0, idle: 0, complete: 0, error: 0 }
  );
  const filtered = tasks.filter(t => matchFilter(t.state, filter)).filter(t =>
    // 「下载完成」下勾选只看异常：只保留已检测且结果不是「文件存在」的任务
    !(filter === "complete" && onlyBad) ||
    (!!fileCheck[t.id] && fileCheck[t.id].result !== "ok")
  );

  /** 检测异常（不存在/无法确认）的已完成任务数 */
  const badCheckCount = tasks.filter(
    t => t.state === "complete" && fileCheck[t.id] && fileCheck[t.id].result !== "ok"
  ).length;

  /** 批量重试所有检测异常任务：清空进度后重新解析并下载 */
  const retryAllBadChecked = () => {
    const list = tasks.filter(t => t.state === "complete" && fileCheck[t.id] && fileCheck[t.id].result !== "ok");
    if (list.length === 0) { return; }
    if (!confirm(`重新下载 ${list.length} 个检测异常的任务？会清空这些任务的进度并重新解析下载。`)) { return; }
    for (const t of list) { restartTask(t.id); }
  };

  /** 筛选 chip 定义：按任务生命周期顺序排列（待开始 → 排队 → 下载/合并 → 完成） */
  const filters: { key: TaskFilter; label: string; count: number }[] = [
    { key: "all", label: i18n.showAll, count: tasks.length },
    { key: "idle", label: i18n.waitDownload || "等待下载", count: counts.idle },
    { key: "queued", label: i18n.queued, count: counts.queued },
    { key: "downloading", label: i18n.downloadingShort, count: counts.downloading },
    { key: "complete", label: i18n.downloadComplete, count: counts.complete }
  ];

  return (
    <div className="taskListView">
      {/* 吸顶区：标题 + 状态筛选 + 操作按钮，列表滚动时保持可见 */}
      <div className="taskStickyHead">
        <h1 className="optionsTitle">{i18n.titleM3U8}</h1>
      {/* 工具行：状态筛选 + 全部停止 + 手动添加 */}
      <div className="taskToolBar">
        <div className="taskFilterBar">
          {filters.map(f => (
            <button
              key={f.key}
              className={`taskFilterChip ${filter === f.key ? "active" : ""} ${f.key}`}
              onClick={() => setFilter(f.key)}
            >
              {f.label}
              {f.count > 0 && <i className="taskFilterCount">{f.count}</i>}
              {/* 失败任务并入下载中：额外用红色徽标提示失败数量 */}
              {f.key === "downloading" && counts.error > 0 && (
                <i className="taskFilterCount error" title="其中失败任务数">
                  {counts.error}
                </i>
              )}
              {/* 合并中并入下载中：蓝色徽标提示其中几个在合并（卡片徽章同样会显示「合并中」） */}
              {f.key === "downloading" && counts.merging > 0 && (
                <i className="taskFilterCount merging" title="其中合并中任务数">
                  {counts.merging}
                </i>
              )}
            </button>
          ))}
        </div>
        <div className="taskToolBtns">
          {/* 并发展示：点击打开弹窗修改（任务并发 + 单视频分片并发），改完直接生效 */}
          {filter === "downloading" && (
            <button
              className="button taskConcurrencyBtn"
              title="点击修改并发设置"
              onClick={openConcurrency}
            >
              {i18n.maxConcurrentTasks || "并发"} {maxParallelTasks} · {i18n.downloadThreads || "分片"} {threadCount}
            </button>
          )}
          {filter === "queued" && counts.queued > 0 && (
            <button className="button" onClick={cancelQueuedTasks} title="取消全部排队任务，回到等待下载">
              {i18n.cancelQueued || "全部取消排队"}
            </button>
          )}
          {/* 有在跑/在解析/在合并的任务就给出批量入口：合并中虽然不能暂停，但同样可以取消 */}
          {filter === "downloading" && counts.active > 0 && (
            <button className="button" onClick={pauseAllActive} title="暂停全部下载中任务（保留已下载数据）">
              {i18n.pauseAll || "全部暂停"}
            </button>
          )}
          {filter === "downloading" && (counts.active > 0 || counts.merging > 0) && (
            <button
              className="button"
              onClick={() => {
                // 危险操作：会释放已下载缓冲，需二次确认
                if (confirm("取消全部进行中的任务（含合并中）？已下载的分片缓冲会被释放，需要重新开始。")) {
                  cancelActiveTasks();
                }
              }}
              title="取消全部进行中的任务（下载中/暂停/合并中），回到等待下载"
            >
              {i18n.cancelDownload || "全部取消下载"}
            </button>
          )}
          {/* 失败任务已并入「下载中」分类：保留原先失败 tab 的批量入口 */}
          {filter === "downloading" && counts.error > 0 && (
            <>
              <button className="button" onClick={retryAllFailed} title="重新下载全部失败任务">
                {i18n.retryAll || "全部重试"} ({counts.error})
              </button>
              <button className="button" onClick={forceMergeAllFailed} title="对全部失败任务跳过失败分片并合并">
                {i18n.forceMergeAll || "全部跳过并合并"}
              </button>
            </>
          )}
          {filter === "complete" && counts.complete > 0 && (
            <>
              {/* 批量处理检测异常：一次性重新下载全部异常任务 */}
              {badCheckCount > 0 && (
                <button
                  className="button"
                  onClick={retryAllBadChecked}
                  title="重新下载所有检测为不存在/无法确认的任务"
                >
                  重试异常 ({badCheckCount})
                </button>
              )}
              <button
                className="button"
                onClick={async () => {
                  const r = await checkAllCompleted();
                  showToast(
                    `检测完成：${r.ok} 个文件正常 · ${r.missing} 个文件不存在 · ${r.unknown} 个无法确认`
                  );
                }}
                title="逐个检测已完成任务的文件是否真实保存（按下载记录校验）"
              >
                检测全部
              </button>
              <button
                className="button"
                onClick={() => {
                  // 危险操作：会删除全部已完成任务记录，需二次确认
                  if (confirm("清理全部下载完成的任务记录？已下载的文件不会被删除。")) {
                    clearCompletedTasks();
                  }
                }}
                title="清理全部下载完成的任务记录（不删文件）"
              >
                {i18n.clearCompleted || "清理已完成"}
              </button>
            </>
          )}
          {/* 分类快捷操作：当前分类下的批量动作，避免逐条点 */}
          {filter === "idle" && counts.idle > 0 && (
            <button className="button" onClick={startAllIdle} title="开始全部等待下载的任务">
              {i18n.startAll || "全部开始"}
            </button>
          )}
          {/* 手动同步：全局工具，只在「全部」分类展示 */}
          {filter === "all" && (
            <button
              className="button syncBtn"
              title={i18n.syncData || "同步数据"}
              disabled={syncing}
              onClick={handleSync}
            >
              {syncing ? "…" : "⟳"} {i18n.syncData || "同步"}
            </button>
          )}
          {/* 全部停止：作用于下载中/合并中任务，只在下载中分类展示 */}
          {filter === "downloading" && hasRunning && (
            <button
              className="button stopAllBtn"
              onClick={() => {
                // 危险操作：停止会释放已下载缓冲，需二次确认
                if (confirm("停止全部进行中的任务？已下载的分片缓冲会被释放，需要从头重试。")) {
                  stopAllDownload();
                }
              }}
            >
              {i18n.stopAll}
            </button>
          )}
          {/* 清空：停止并关闭全部任务，仅在「全部」分类下显示，避免在已完成等分类里误清其他任务 */}
          {filter === "all" && tasks.length > 0 && (
            <button
              className="button stopAllBtn"
              title="停止并关闭全部任务（不删除已下载的文件）"
              onClick={() => {
                // 危险操作：移除全部任务记录，需二次确认
                if (confirm("清空全部任务记录？进行中的下载会停止，已下载的文件不会被删除。")) {
                  closeAllTasks();
                }
              }}
            >
              {i18n.clearAll}
            </button>
          )}
          {/* 手动添加：展开/收起自定义 URL 解析表单 */}
          <button
            className={`button addTaskBtn ${showForm ? "active" : ""}`}
            title={i18n.addTask}
            onClick={() => setShowForm(v => !v)}
          >
            {showForm ? "×" : "+"}
          </button>
        </div>
      </div>
      </div>
      {/* 「下载完成」下的子筛选：全部 / 只看异常，与主状态分类区分开 */}
      {filter === "complete" && (
        <div className="taskSubFilter">
          <button
            className={`taskSubChip ${onlyBad ? "" : "active"}`}
            onClick={() => setOnlyBad(false)}
          >
            全部
            <i className="taskFilterCount">{counts.complete}</i>
          </button>
          <button
            className={`taskSubChip ${onlyBad ? "active" : ""}`}
            onClick={() => setOnlyBad(true)}
            title="只显示检测为「文件不存在 / 无法确认」的任务"
          >
            只看异常
            {badCheckCount > 0 && <i className="taskFilterCount error">{badCheckCount}</i>}
          </button>
        </div>
      )}
      {/* 手动解析弹窗（兜底：粘贴 m3u8 地址/文本解析下载）；点遮罩关闭 */}
      {showForm && (
        <div className="taskAddMask" onClick={() => setShowForm(false)}>
          <div className="taskAddModal" onClick={e => e.stopPropagation()}>
            <div className="taskAddModalHead">
              <span>{i18n.addTask}</span>
              <button
                className="taskChipClose"
                title={i18n.close}
                onClick={() => setShowForm(false)}
              >
                ×
              </button>
            </div>
            <div className="taskAddModalBody">
              <M3u8CustomForm />
            </div>
          </div>
        </div>
      )}
      {/* 并发设置弹窗：任务并发 + 单视频分片并发，保存后立即生效（进行中的任务也会调整） */}
      {showConcurrency && (
        <div className="taskAddMask" onClick={() => setShowConcurrency(false)}>
          <div className="taskAddModal" onClick={e => e.stopPropagation()}>
            <div className="taskAddModalHead">
              <span>并发设置</span>
              <button
                className="taskChipClose"
                title={i18n.close}
                onClick={() => setShowConcurrency(false)}
              >
                ×
              </button>
            </div>
            <div className="taskAddModalBody">
              <div
                className="concurrencyRow"
                style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 12 }}
              >
                <span>{i18n.maxConcurrentTasks || "同时下载任务数"}</span>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={draftTasks}
                  onChange={e => setDraftTasks(parseInt(e.target.value) || 1)}
                  style={{ width: 72 }}
                />
              </div>
              <div
                className="concurrencyRow"
                style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}
              >
                <span>{i18n.downloadThreads || "单视频分片并发"}</span>
                <input
                  type="number"
                  min={1}
                  max={32}
                  value={draftThreads}
                  onChange={e => setDraftThreads(parseInt(e.target.value) || 1)}
                  style={{ width: 72 }}
                />
              </div>
              <div style={{ fontSize: 12, opacity: 0.7, marginTop: 10 }}>
                任务并发：同时占用下载名额的任务数（1~10，暂停中仍占缓冲的任务也计入）；分片并发：一个视频同时下载几个分片（1~32）。保存后立即生效。
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
                <button className="button" onClick={() => setShowConcurrency(false)}>取消</button>
                <button className="button" onClick={saveConcurrency}>保存</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* 页面内轻提示：批量检测/操作结果反馈，几秒后自动消失 */}
      {toast && <div className="taskToast">{toast}</div>}
      {/* 全部视图：提示哪些记录没能写入本地存储，刷新/关闭时会丢失 */}
      {filter === "all" && tasks.some(t => unsavedIds[t.id]) && (
        <div style={{ color: "#f59e0b", fontSize: 12, margin: "6px 0" }}>
          有 {tasks.filter(t => unsavedIds[t.id]).length} 个任务记录未写入本地存储（超出上限或写入失败），
          刷新/关闭页面会丢失；刷新或关闭时浏览器会再次确认。
        </div>
      )}
      <div className="taskList">
        {filtered.length === 0 ? (
          <div className="taskListEmpty">
            {showForm
              ? ""
              : filter === "complete" && onlyBad
                ? "没有检测异常的任务"
                : i18n.noData}
          </div>
        ) : (
          sortTasksForDisplay(filtered, filter).map(task => (
            <TaskCard
              key={task.id}
              task={task}
              expanded={task.id === activeTaskId}
              showUnsaved={filter === "all"}
            />
          ))
        )}
      </div>
    </div>
  );
}

/** M3U8 应用主容器组件 */
export function M3u8App() {
  const { ready, tasks, unsavedIds, secondary, takeOverPrimary, focusPrimaryPage } = useM3u8Store();

  /** 注入移动端样式表（public/options 已由 src/m3u8.tsx 入口静态 import） */
  React.useEffect(() => {
    if (!G.isMobile) { return; }
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.type = "text/css";
    link.href = chrome.runtime.getURL("assets/css/mobile.css");
    document.head.appendChild(link);
  }, []);

  /**
   * 有任务记录没写进本地存储（超出上限/写入失败）时，刷新或关闭页面前弹出浏览器确认，
   * 由用户决定是否丢弃；用户交互后浏览器才会显示该拦截。
   */
  React.useEffect(() => {
    const hasUnsaved = tasks.some(t => unsavedIds[t.id]);
    if (!hasUnsaved) { return; }
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Chrome 需要设置 returnValue 才会弹确认框（不支持自定义文案）
      e.returnValue = "";
      return "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [tasks, unsavedIds]);

  // 多开保护：副实例不展示任务列表，避免两页同时操作同一批任务记录
  if (secondary) {
    return (
      <section id="pageOwnerNotice" className="pageOwnerNotice">
        <div className="optionBox">
          <h3>已有另一个下载页在管理任务</h3>
          <p>
            {secondary.takenOver
              ? "任务管理已切换到另一个下载页，本页不再保存任务记录，可以关闭本页。"
              : "为避免多个页面互相覆盖任务记录，本页已暂停任务管理。"}
          </p>
          <div className="pageOwnerActions">
            {secondary.tabId != null && (
              <button className="button" onClick={focusPrimaryPage}>
                前往下载页
              </button>
            )}
            <button className="button" onClick={takeOverPrimary}>
              在此页接管
            </button>
          </div>
          <p className="pageOwnerHint">
            接管后本页会重新载入并恢复已保存的任务记录。
          </p>
        </div>
      </section>
    );
  }

  // G 未就绪时显示 loading
  if (!ready) {
    return (
      <section id="loading">
        <div className="optionBox" data-i18n="loading">
          {i18n.loading}
        </div>
      </section>
    );
  }

  // 任务列表视图（唯一视图；无任务时显示空态，右上角「+」展开手动解析表单）
  // 标题与操作栏由 TaskListView 内的吸顶区渲染
  return (
    <div className="m3u8_wrapper taskPageFull">
      <section id="m3u8List">
        <TaskListView />
      </section>
    </div>
  );
}
