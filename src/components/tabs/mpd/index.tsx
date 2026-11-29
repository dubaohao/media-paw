// @ts-nocheck
/**
 * MPD 下载页主容器（下载管理器式布局：列表 + 卡片原地展开）
 * 参考 m3u8 下载页改造为多任务页面：
 * - 顶部：标题 + 任务数统计 + 全部停止 / 清空 / 手动添加
 * - 任务卡片列表（新任务在上）：状态徽章 / 标题 / 进度 / 创建时间 / 关闭
 * - 点击卡片原地展开详情：已解析任务复用 MpdInfoPanel + MpdDownloadList，
 *   未解析任务展示留档地址与「解析并下载」入口
 */
import React, { useEffect, useRef, useState } from "react";
import { i18n } from "~lib/init";
import { loadCSS } from "~lib/function";
import { useMpdStore, MpdStoreProvider } from "./store";
import { MpdInfoPanel } from "./components/MpdInfoPanel";
import { MpdDownloadList } from "./components/MpdDownloadList";

/**
 * 任务状态的展示信息（徽章文案 + 样式类）
 * downloading/merging 共用蓝色脉冲样式
 */
function taskStateInfo(state: string) {
  switch (state) {
    case "parsing":
      return { cls: "downloading", text: i18n.loading || "解析中" };
    case "queued":
      return { cls: "", text: i18n.queued || "排队中" };
    case "downloading":
      return { cls: "downloading", text: i18n.downloadingShort || "下载中" };
    case "merging":
      return { cls: "downloading", text: i18n.merging || "合并中" };
    case "complete":
      return { cls: "complete", text: i18n.downloadComplete || "已完成" };
    case "error":
      return { cls: "error", text: i18n.downloadFailed || "下载失败" };
    case "ready":
      return { cls: "", text: i18n.waitDownload || "待下载" };
    default:
      return { cls: "", text: i18n.waitDownload || "等待下载" };
  }
}

/**
 * 格式化任务创建时间：当年显示 MM-DD HH:mm:ss，跨年显示 YYYY-MM-DD HH:mm:ss
 * @param ts 时间戳
 * @returns 展示字符串
 */
function formatCreatedAt(ts?: number): string {
  if (!ts) { return ""; }
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  const date =
    d.getFullYear() === new Date().getFullYear()
      ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
      : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 展开的任务详情区：读取 activeTask 派生视图渲染 */
function TaskDetail() {
  const { tasks, activeTaskId, restartTask } = useMpdStore();
  const task = tasks.find(t => t.id === activeTaskId);
  if (!task) { return null; }

  // 解析中
  if (task.state === "parsing") {
    return (
      <div className="taskDetail">
        <div className="optionBox taskDetailLoading">{i18n.loading || "加载中"}</div>
      </div>
    );
  }

  // 尚未解析（恢复的任务 / 解析失败）：展示留档地址与「解析并下载」
  if (!task.manifest) {
    return (
      <div className="taskDetail">
        <div className="optionBox">
          <div className="infoCard">
            <div className="infoRow">
              <span className="infoLabel">视频地址</span>
              <div className="infoValue">
                <a href={task.url} target="_blank" rel="noreferrer" title={task.url}>
                  {task.url}
                </a>
              </div>
            </div>
            {task.tabUrl && (
              <div className="infoRow">
                <span className="infoLabel">来源网页</span>
                <div className="infoValue">
                  <a
                    href={task.tabUrl}
                    target="_blank"
                    rel="noreferrer"
                    title={task.tabUrl}
                  >
                    {task.tabUrl}
                  </a>
                </div>
              </div>
            )}
          </div>
          {task.tips && <div className="error">{task.tips}</div>}
          <button type="button" onClick={() => restartTask(task.id)}>
            {i18n.parser || "解析"}并下载
          </button>
        </div>
      </div>
    );
  }

  // 已解析：信息面板 + 轨道下载列表（两者读取 activeTask 派生视图）
  return (
    <div className="taskDetail">
      <div className="optionBox">
        <MpdInfoPanel />
        <div className="line"></div>
        <MpdDownloadList />
      </div>
    </div>
  );
}

/** 任务卡片：状态徽章 + 标题 + 进度条 + 创建时间；点击原地展开/收起详情 */
function TaskCard({ task, expanded }: { task: any; expanded: boolean }) {
  const { setActiveTaskId, closeTask, retryTask } = useMpdStore();
  const name = task.title || task.url || task.id;
  const info = taskStateInfo(task.state);
  const active = task.state === "downloading" || task.state === "merging";

  return (
    <div
      className={`taskCard ${task.state} ${expanded ? "expanded" : ""}`}
      onClick={() => setActiveTaskId(expanded ? null : task.id)}
    >
      <div className="taskCardHead">
        {/* 状态徽章 */}
        <span className={`taskBadge ${info.cls}`}>
          <span className={`taskDot ${info.cls}`} />
          {info.text}
        </span>
        <div className="taskCardOps">
          {/* 失败任务：重试（无解析结果时从头解析，有清单时整部重下） */}
          {task.state === "error" && (
            <button
              className="taskMiniBtn resume"
              title={i18n.retryDownload || "重试"}
              onClick={e => {
                e.stopPropagation();
                retryTask(task.id);
              }}
            >
              ↻
            </button>
          )}
          <button
            className="taskChipClose"
            title={i18n.close || "关闭"}
            onClick={e => {
              e.stopPropagation();
              closeTask(task.id);
            }}
          >
            ×
          </button>
        </div>
      </div>
      <div className="taskCardName" title={name}>
        {name}
      </div>
      <div className="taskCardBar">
        <div
          className="taskCardBarFill"
          style={{ width: `${task.progress}%` }}
        />
      </div>
      <div className="taskCardMeta">
        <span className="taskCardPct">{task.progress}%</span>
        {task.tracks.length > 0 && (
          <span>
            {task.selectedIds.length}/{task.tracks.length} 轨道
          </span>
        )}
        {task.state === "error" && task.tips && (
          <span className="taskCardErr" title={task.tips}>
            {task.tips}
          </span>
        )}
        {task.createdAt > 0 && (
          <span
            className="taskCardTime"
            title={`创建时间：${formatCreatedAt(task.createdAt)}`}
          >
            {formatCreatedAt(task.createdAt)}
          </span>
        )}
      </div>
      {active && <span className="taskCardPulse" />}
      {expanded && (
        <div className="taskCardDetail" onClick={e => e.stopPropagation()}>
          <TaskDetail />
        </div>
      )}
    </div>
  );
}

/** 任务列表视图：统计 + 全部停止 / 清空 / 手动添加 + 任务卡片（新任务在上） */
function TaskListView() {
  const {
    tasks,
    activeTaskId,
    stopAllDownload,
    closeAllTasks,
    addTask,
    setActiveTaskId
  } = useMpdStore();
  /** 手动添加弹窗展开态 */
  const [showForm, setShowForm] = useState(false);
  const [url, setUrl] = useState("");
  const [referer, setReferer] = useState("");
  /** 提交中标记（防连点） */
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  // 有新任务加入后自动收起表单
  useEffect(() => {
    if (tasks.length > 0) {
      setShowForm(false);
    }
  }, [tasks.length]);

  /**
   * 手动添加：提交即 addTask（不再用 chrome.tabs.update 重开页面）
   */
  const handleAdd = async () => {
    const value = url.trim();
    if (!value || submittingRef.current) { return; }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const id = await addTask({
        url: value,
        requestHeaders: referer.trim() ? { referer: referer.trim() } : {}
      });
      setActiveTaskId(id);
      setShowForm(false);
      setUrl("");
      setReferer("");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const running = tasks.filter(
    t => t.state === "downloading" || t.state === "merging" || t.state === "queued"
  ).length;
  const completed = tasks.filter(t => t.state === "complete").length;
  const failed = tasks.filter(t => t.state === "error").length;

  return (
    <div className="taskListView">
      <div className="taskToolBar">
        {/* 任务数统计 */}
        <div className="taskFilterBar">
          <span className="taskFilterChip">
            总任务 <i className="taskFilterCount">{tasks.length}</i>
          </span>
          <span className="taskFilterChip">
            进行中 <i className="taskFilterCount">{running}</i>
          </span>
          <span className="taskFilterChip complete">
            已完成 <i className="taskFilterCount">{completed}</i>
          </span>
          <span className="taskFilterChip error">
            失败 <i className="taskFilterCount">{failed}</i>
          </span>
        </div>
        <div className="taskToolBtns">
          {running > 0 && (
            <button className="button stopAllBtn" onClick={stopAllDownload}>
              {i18n.stopAll || "全部停止"}
            </button>
          )}
          {tasks.length > 0 && (
            <button className="button stopAllBtn" onClick={closeAllTasks}>
              {i18n.clearAll || "清空"}
            </button>
          )}
          <button
            className={`button addTaskBtn ${showForm ? "active" : ""}`}
            title={i18n.addTask || "添加任务"}
            onClick={() => setShowForm(v => !v)}
          >
            {showForm ? "×" : "+"}
          </button>
        </div>
      </div>

      {/* 手动添加弹窗：粘贴 MPD 地址 + 可选 Referer */}
      {showForm && (
        <div className="taskAddMask" onClick={() => setShowForm(false)}>
          <div className="taskAddModal" onClick={e => e.stopPropagation()}>
            <div className="taskAddModalHead">
              <span>{i18n.addTask || "添加任务"}</span>
              <button
                className="taskChipClose"
                title={i18n.close || "关闭"}
                onClick={() => setShowForm(false)}
              >
                ×
              </button>
            </div>
            <div className="taskAddModalBody">
              <div className="block">
                <p>MPD 地址</p>
                <input
                  type="text"
                  className="fullInput"
                  style={{ width: "100%", marginBottom: 8 }}
                  placeholder="https://.../manifest.mpd"
                  value={url}
                  onChange={e => setUrl(e.target.value)}
                />
                <p>Referer（可选）</p>
                <input
                  type="text"
                  className="fullInput"
                  style={{ width: "100%", marginBottom: 8 }}
                  placeholder="https://..."
                  value={referer}
                  onChange={e => setReferer(e.target.value)}
                />
                <button
                  type="button"
                  onClick={handleAdd}
                  disabled={submitting || !url.trim()}
                >
                  {i18n.addTask || "添加任务"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 任务卡片列表：倒序（新任务在上） */}
      <div className="taskList">
        {tasks.length === 0 ? (
          <div className="taskListEmpty">{i18n.noData || "暂无任务"}</div>
        ) : (
          [...tasks].reverse().map(task => (
            <TaskCard
              key={task.id}
              task={task}
              expanded={task.id === activeTaskId}
            />
          ))
        )}
      </div>
    </div>
  );
}

/** MPD 应用主容器：副实例提示 / G 未就绪 loading / 任务列表 */
function MpdApp() {
  const { ready, secondary, takeOverPrimary, focusPrimaryPage } = useMpdStore();

  // 多开保护：副实例不展示任务列表，避免两页同时操作同一批任务记录
  if (secondary) {
    return (
      <section id="pageOwnerNotice" className="pageOwnerNotice">
        <div className="optionBox">
          <h3>已有另一个 MPD 下载页在管理任务</h3>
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

  // G 初始化 / 主实例选举未完成时显示 loading
  if (!ready) {
    return (
      <section id="loading">
        <div className="optionBox" data-i18n="loading">
          {i18n.loading || "加载中"}
        </div>
      </section>
    );
  }

  return (
    <section id="mpdList">
      <h1 className="optionsTitle">{i18n.titledash || "MPD 下载"}</h1>
      <TaskListView />
    </section>
  );
}

/** MPD 页面根组件：注入运行时样式与标题，套 StoreProvider 后挂载主视图 */
export default function MpdPage() {
  useEffect(() => {
    // 运行时样式：移动端 mobile.css（UA 条件）+ 用户自定义 G.css
    loadCSS();
    document.title = i18n.titledash || "titledash";
  }, []);

  return (
    <div className="dash taskPageFull">
      <MpdStoreProvider>
        <MpdApp />
      </MpdStoreProvider>
    </div>
  );
}
