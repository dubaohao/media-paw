// @ts-nocheck
/**
 * M3U8 解析器页面 React 状态管理（多任务版）
 * 迁移自 js/m3u8.js 的全局变量与下载状态
 *
 * 多任务设计：
 * - 页面内可同时承载多个下载任务（tasks 数组），每个任务独立解析/下载/合并
 * - 组件默认读取 activeTask（当前查看的任务），操作动作均作用于 activeTask
 * - popup 通过 m3u8AddTask 消息向本页面追加任务（复用同一页面，不再新开标签）
 * - 每任务的请求头（Referer/Cookie）独立安装为 DNR 会话规则；多任务并发时后装规则优先
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { G, i18n } from "~lib/init";
import { sendMessage } from "~components/shared/api";
import { isM3U8 } from "~components/shared/format";
import {
  AESDecryptor,
  createStreamSaver,
  downloadM3u8,
  mergeTs,
  m3u8Parser,
  estimateSize,
  GetFileName,
  Base64ToArrayBuffer,
  HexStringToArrayBuffer,
  StringToUint8Array,
  ArrayBufferToBase64,
  ArrayBufferToHexString,
  isHexKey,
  type DownloadOptions,
  type SegmentProgress,
  type ParsedPlaylist,
  defaultDownloadOptions,
  M3u8Downloader
} from "~lib/m3u8-parser";
import { broadcastProgress } from "~lib/broadcast";

/** 下载阶段 */
export type DownloadState =
  | "idle"
  | "queued"
  | "parsing"
  | "parsed"
  | "downloading"
  | "paused"
  | "merging"
  | "complete"
  | "error";

/** 任务级并发默认上限（设置项 M3u8MaxTasks 可调）。
 *  每个任务会把整部视频的分片缓冲留在页面内存中，并发过高会迅速耗尽渲染进程内存导致全部任务卡死。
 *  注意：保留已下载数据的失败任务同样占用并发槽（阻塞队列，等用户处理后再继续） */
const DEFAULT_MAX_PARALLEL_TASKS = 5;
/** 任务级并发可调范围上限 */
const MAX_PARALLEL_TASKS_LIMIT = 10;

/** 规整并发上限：非法值回退默认，范围 1~10 */
function clampMaxTasks(value: any): number {
  const n = parseInt(value);
  if (!Number.isFinite(n)) { return DEFAULT_MAX_PARALLEL_TASKS; }
  return Math.min(MAX_PARALLEL_TASKS_LIMIT, Math.max(1, n));
}

/** 单任务分片并发上下限（与设置页「下载线程数」输入框一致） */
const MIN_THREADS = 1;
const MAX_THREADS = 32;
const DEFAULT_THREADS = 6;

/** 规整分片并发：非法值回退默认 6，范围 1~32 */
function clampThreads(value: any): number {
  const n = parseInt(value);
  if (!Number.isFinite(n)) { return DEFAULT_THREADS; }
  return Math.min(MAX_THREADS, Math.max(MIN_THREADS, n));
}

/** 卡死看门狗：下载中的任务连续该时长没有任何字节进度 → 判定挂起并中止（可从头重试） */
const STALL_TIMEOUT_MS = 60 * 1000;
/** 解析超时：拉取 m3u8 清单超过该时长无响应 → 中止并报错（避免任务永久停在「解析中」） */
const PARSE_TIMEOUT_MS = 30 * 1000;
/** 看门狗巡检间隔 */
const STALL_CHECK_INTERVAL_MS = 10 * 1000;

/** 暂停任务累计缓冲上限：超过后释放最早暂停任务的缓冲，避免暂停任务长期占用整片内存 */
const PAUSED_BUFFER_LIMIT = 1500 * 1024 * 1024;

/** 失败任务保留缓冲的总预算：失败任务默认保留已下载分片（阻塞队列），
 *  合计超过该预算时从最旧的失败任务开始释放，避免多条失败任务把渲染进程内存撑爆 */
const FAILED_BUFFER_LIMIT = 1500 * 1024 * 1024;

/** 自动跳过失败分片合并：失败分片数 ≤ 该值且成功占比 > 阈值（98%）时，
 *  直接跳过失败分片合并并标记为下载完成（不再阻塞队列等用户处理） */
const AUTO_SKIP_MERGE_MAX_FAILED = 10;
const AUTO_SKIP_MERGE_MIN_RATIO = 0.98;

/** 持久化任务记录条数上限（只保留最新的），避免 storage.local 配额写满导致保存静默失效 */
const TASK_RECORD_LIMIT = 200;

/** 多开保护：主实例锁的 storage key（只有主实例恢复/保存任务记录，避免多页互相覆盖） */
const PAGE_OWNER_KEY = "m3u8PageOwner";
/** 主实例心跳间隔 */
const PAGE_OWNER_HEARTBEAT_MS = 4000;
/** 超过该时长未心跳视为主实例已失效（浏览器崩溃/强关标签页） */
const PAGE_OWNER_STALE_MS = 12000;

/** 主实例锁信息 */
interface PageOwnerInfo {
  /** 页面实例 id（每次加载都不同） */
  instanceId: string;
  /** 主实例所在标签页 id（用于「前往下载页」） */
  tabId: number | null;
  /** 最近心跳时间戳 */
  ts: number;
}

/** 主实例锁存储区：优先 session（随浏览器关闭失效），不支持时退回 local */
function pageOwnerArea(): chrome.storage.StorageArea {
  return (chrome.storage as any).session || chrome.storage.local;
}

/** 任务状态 → 嗅探记录下载状态映射（updateTask 中回写 background 用） */
const TASK_TO_MEDIA_STATE: Record<string, string> = {
  downloading: "downloading",
  merging: "merging",
  queued: "queued",
  // 停止/取消后回到 idle：回写非空状态，避免侧边栏仍停留在「等待下载」
  idle: "idle",
  complete: "done",
  error: "error"
};

/** 任务进度聚合 */
interface TaskProgress {
  success: number;
  total: number;
  percent: number;
  buffersize: number;
  duration: number;
}

/** 任务运行时资源（可变引用，不触发渲染） */
interface TaskRuntime {
  /** 该任务的分片下载器实例 */
  down: M3u8Downloader | null;
  /** 流式下载写入器（streamSaver） */
  fileStream?: any;
  /** AES 解密器 */
  decryptor: AESDecryptor;
  /** fMP4 初始化段缓存（key = 分片 url） */
  initData: Map<string, any>;
  /** 解密密钥缓存（key = 密钥 url） */
  keyContent: Map<string, any>;
  /** 下载上下文（forceMerge 合并时需要复用） */
  ctx: any;
  /** 该任务 autoDown 是否已启动过 */
  autoDownStarted: boolean;
  /** 最后一次收到字节进度的时刻（卡死看门狗判断用） */
  lastProgressAt: number;
  /** 该任务的 DNR 请求头规则 id */
  dnrRuleId?: number;
}

/** 单个下载任务 */
export interface M3u8Task {
  /** 任务唯一 id */
  id: string;
  /** 任务创建时间（时间戳，用于卡片展示与判断先后顺序） */
  createdAt: number;
  /** 结束时间（下载完成/失败时记录，重新开始后清空） */
  finishedAt?: number;
  /** 创建任务时来源网页的地址（留档：便于日后回到原网页重新抓取/下载） */
  sourcePageUrl: string;
  /** m3u8 地址 */
  url: string;
  /** 视频标题 */
  title?: string | null;
  /** 目标文件名（URL 参数） */
  fileName?: string | null;
  /** 嗅探来源页 tabId */
  tabId?: number;
  /** 来源页 origin */
  initiator?: string | null;
  /** 嗅探到的请求头 */
  requestHeaders: any;
  /** 嗅探 requestId（side panel 进度对应） */
  requestId?: string | null;
  /** 在线 ffmpeg 参数 */
  ffmpeg?: string | null;
  /** ffmpeg 任务 id */
  taskId?: string | null;
  /** ffmpeg 任务总数 */
  quantity?: string | null;
  /** 解析完成后自动开始下载 */
  autoDown?: boolean;
  state: DownloadState;
  playlist: ParsedPlaylist | null;
  segments: SegmentProgress[];
  progress: TaskProgress;
  options: DownloadOptions;
  tips: string;
  keyInfo: {
    method: string;
    keyUrl: string;
    keyHex: string;
    keyBase64: string;
    iv: string;
  } | null;
  possibleKeys: string[];
  runtime: TaskRuntime;
}

/** 任务记录的持久化存储键（chrome.storage.local，刷新/关闭页面、浏览器重启后仍在） */
const TASK_STORE_KEY = "m3u8TaskRecords";

/**
 * 可持久化的任务记录：只保留元数据与状态，
 * 剔除 runtime（下载器/缓冲/Map）、playlist、segments 等不可序列化或体积大的字段
 */
interface PersistedTask {
  id: string;
  /** 创建时间（旧记录可能没有，恢复时忽略） */
  createdAt?: number;
  /** 结束时间（完成/失败，旧记录可能没有） */
  finishedAt?: number;
  /** 来源网页地址（留档） */
  tabUrl?: string;
  url: string;
  title?: string | null;
  fileName?: string | null;
  tabId?: number;
  initiator?: string | null;
  requestHeaders?: any;
  requestId?: string | null;
  ffmpeg?: string | null;
  taskId?: string | null;
  quantity?: string | null;
  options: DownloadOptions;
  state: DownloadState;
  progress: TaskProgress;
  tips: string;
}

/** 新任务参数（URL 参数与 m3u8AddTask 消息共用） */
export interface TaskParams {
  url?: string;
  /** 来源网页地址（视频所在页面，用于留档与日后重新下载） */
  tabUrl?: string | null;
  title?: string | null;
  fileName?: string | null;
  tabId?: number;
  initiator?: string | null;
  requestHeaders?: any;
  requestId?: string | null;
  ffmpeg?: string | null;
  taskId?: string | null;
  quantity?: string | null;
  autoDown?: boolean;
  autoClose?: boolean;
}

/** 任务当前保留在内存中的分片字节数（优先取下载器实时值，回退到任务进度记录） */
function bufferBytes(task: M3u8Task): number {
  return task.runtime?.down?.buffersize ?? task.progress?.buffersize ?? 0;
}

/** 失败任务是否仍持有已下载数据：这类任务会占用并发槽，阻塞新任务直到用户处理 */
function isHeldFailure(task: M3u8Task | undefined | null): boolean {
  return !!task && task.state === "error" && !!task.runtime?.down && bufferBytes(task) > 0;
}

/**
 * 占用并发槽的任务数：下载中 / 合并中 / 已暂停（仍保留整部缓冲）/ 保留数据的失败任务。
 * 暂停也占槽：否则「暂停几个 + 再开几个」会让内存里同时堆多份完整视频缓冲。
 */
function occupiedSlots(list: M3u8Task[]): number {
  return list.filter(t =>
    t.state === "downloading" ||
    t.state === "merging" ||
    t.state === "paused" ||
    isHeldFailure(t)
  ).length;
}

interface StoreValue {
  ready: boolean;
  /**
   * 多开保护：非 null 表示本页不是任务主实例（另一个下载页正在管理任务），
   * 本页不恢复也不保存任务记录，由页面展示提示，避免多页互相覆盖记录
   */
  secondary: { tabId: number | null; takenOver: boolean } | null;
  /** 在当前页接管任务管理（写入主实例锁并重载，随后正常恢复任务记录） */
  takeOverPrimary: () => void;
  /** 前往正在管理任务的主实例下载页 */
  focusPrimaryPage: () => void;
  /** 任务列表（任务栏渲染） */
  tasks: M3u8Task[];
  /** 当前查看的任务 id */
  activeTaskId: string | null;
  setActiveTaskId: (id: string) => void;
  /** 追加任务并自动解析（m3u8AddTask 消息入口），返回任务 id */
  addTask: (params: TaskParams) => Promise<string>;
  /** 手动同步：从 background 补齐未关联任务的 m3u8 记录，返回补齐数 */
  syncTasks: () => Promise<number>;
  /** 关闭并移除任务（下载中先停止，同时移除其请求头规则） */
  closeTask: (id: string) => void;
  /** 清空：停止并关闭全部任务（不联动侧边栏） */
  closeAllTasks: () => void;
  // —— 以下均为 activeTask 视图（无任务时为空默认值）——
  playlist: ParsedPlaylist | null;
  /** 当前任务的视频地址（即使缓冲/清单已释放也保留，用于留档展示与重新下载） */
  sourceUrl: string;
  /** 当前任务的来源网页地址（留档） */
  sourcePageUrl: string;
  segments: SegmentProgress[];
  progress: TaskProgress;
  downloadState: DownloadState;
  options: DownloadOptions;
  tips: string;
  keyInfo: {
    method: string;
    keyUrl: string;
    keyHex: string;
    keyBase64: string;
    iv: string;
  } | null;
  possibleKeys: string[];
  /** 任务级并发上限（同时下载的任务数，设置项 M3u8MaxTasks） */
  maxParallelTasks: number;
  /** 修改任务级并发上限（写入设置并立即补位排队任务） */
  setMaxParallelTasks: (n: number) => void;
  /** 单任务分片并发数（设置项 M3u8Thread） */
  threadCount: number;
  /** 修改单任务分片并发数（写入设置，并立即作用到进行中与后续任务） */
  setThreadCount: (n: number) => void;
  /** 批量：重试全部失败任务 */
  retryAllFailed: () => void;
  /** 批量：依次跳过失败并合并所有保留缓冲的失败任务 */
  forceMergeAllFailed: () => void;
  /** 批量：开始全部「等待下载」（idle）任务 */
  startAllIdle: () => void;
  /** 批量：取消全部排队中的任务（回到等待下载） */
  cancelQueuedTasks: () => void;
  /** 批量：取消全部下载中/已暂停的任务（释放缓冲，回到等待下载） */
  cancelActiveTasks: () => void;
  /** 单条取消：排队中/下载中/已暂停 → 回到等待下载 */
  cancelTask: (taskId: string) => void;
  /** 批量：暂停全部下载中的任务（保留缓冲） */
  pauseAllActive: () => void;
  /** 批量：清理全部「下载完成」任务记录 */
  clearCompletedTasks: () => void;
  updateOptions: (patch: Partial<DownloadOptions>) => void;
  parseUrl: (url: string, requestHeaders?: any) => Promise<void>;
  parseText: (text: string, baseUrl?: string) => Promise<void>;
  startDownload: () => Promise<void>;
  stopDownload: () => void;
  /** 切换任务暂停/继续（按 id）：下载中→暂停、已暂停→继续；侧边栏广播同步 */
  togglePauseTask: (id: string) => void;
  /** 停止所有进行中的任务（下载中/合并中） */
  stopAllDownload: () => void;
  retrySegment: (index: number) => void;
  /** 一键重试所有失败分片 */
  retryAllErrors: () => void;
  /** 重试指定失败任务（卡片级）：失败后缓冲已释放，复用已解析清单整部重新下载 */
  retryTask: (taskId: string) => void;
  /** 开始指定任务（卡片级）：有清单直接下载，无清单重新解析并自动开始 */
  startTask: (taskId: string) => void;
  /** 从头重试指定任务（卡片级）：中止当前下载、清空进度后重新解析并自动开始完整下载 */
  restartTask: (taskId: string) => void;
  /** 强制合并：跳过失败分片，用已下载完成的 buffer 合并输出 */
  forceMerge: () => void;
  /** 当前任务是否还持有下载缓冲（失败/停止/关闭后会释放，此时只能整部重新下载） */
  buffersAvailable: boolean;
  /** 最终保存的文件名（含扩展名，与 mergeTs 计算逻辑一致） */
  displayFileName: string;
  setKeyInfo: (info: any) => void;
  addPossibleKey: (key: string) => void;
}

const StoreContext = createContext<StoreValue | null>(null);

/** DNR 规则 id 基数（避开 setRequestHeaders 等调用方使用的 tabId 值域） */
const DNR_BASE = 200000;

/** 计算任务最终保存的文件名（含扩展名）
 * 规则与 mergeTs 保持一致：customFilename > URL 参数 filename > m3u8 url 提取；
 * 文件名自带合法扩展名时直接沿用，否则 mp4/ffmpeg → mp4、其余从首分片 URL 推断
 * （任务列表卡片复用此函数显示每个任务的文件名）
 */
export function computeFileName(task: M3u8Task): string {
  let name =
    task.options.customFilename || task.fileName || GetFileName(task.url || "");
  if (!name) {
    return "";
  }
  // ffmpeg 合并/转码任务最终由 ffmpeg 产出 mp4（mergeTs 的 ffmpeg 分支固定拼 .mp4）
  const ffmpegOut = !!(task.options.mp4 || task.options.ffmpeg || task.ffmpeg);
  // 文件名自带 1-4 位字母数字扩展名：直接沿用（与 mergeTs 的 originalExt 优先逻辑一致）
  if (/\.[a-zA-Z0-9]{1,4}$/.test(name) && !ffmpegOut) {
    return name;
  }
  // 去掉原有扩展名（mergeTs 会重新拼接）
  if (/\.[a-zA-Z0-9]{1,4}$/.test(name)) {
    name = name.split(".").slice(0, -1).join(".");
  }
  // 扩展名：mp4 转码 / ffmpeg 场景为 mp4，否则取 initSegment 或首分片 url 的扩展名
  let ext = "ts";
  if (ffmpegOut) {
    ext = "mp4";
  } else {
    const first: any = task.playlist?.fragments?.[0];
    const extUrl =
      first?.initSegment?.url && !first.initSegment.url.startsWith("data:")
        ? first.initSegment.url
        : first?.url || "";
    const candidate = extUrl
      .split("/")
      .pop()
      ?.split("?")
      .shift()
      ?.split(".")
      .pop();
    if (candidate) {
      ext = candidate;
    }
  }
  return `${name}.${ext}`;
}

/** M3U8 Store Provider：封装多任务解析/下载/状态管理 */
export function M3u8StoreProvider(props: {
  url?: string | null;
  /** 来源网页地址（留档用） */
  tabUrl?: string | null;
  requestHeaders?: any;
  requestId?: string | null;
  title?: string | null;
  fileName?: string | null;
  tabId?: number;
  initiator?: string | null;
  ffmpeg?: string | null;
  taskId?: string | null;
  quantity?: string | null;
  autoDown?: boolean;
  autoClose?: boolean;
  children: React.ReactNode;
}) {
  const {
    url,
    tabUrl,
    requestHeaders = {},
    requestId,
    title,
    fileName,
    tabId,
    initiator,
    ffmpeg,
    taskId,
    quantity,
    autoDown,
    autoClose
  } = props;

  const [ready, setReady] = useState(false);
  /** 任务列表 */
  const [tasks, setTasks] = useState<M3u8Task[]>([]);
  /** 当前查看的任务 id */
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  /** 任务级并发上限（设置项 M3u8MaxTasks，默认 5）：同时下载几个任务 */
  const [maxParallelTasks, setMaxParallelTasks] = useState<number>(
    () => clampMaxTasks(G.M3u8MaxTasks)
  );
  /** 单任务分片并发数（设置项 M3u8Thread，默认 6）：一个视频同时下载几个分片 */
  const [threadCount, setThreadCount] = useState<number>(
    () => clampThreads(G.M3u8Thread)
  );

  // —— refs：供事件回调/消息监听读取最新值 ——
  const tasksRef = useRef<M3u8Task[]>([]);
  /**
   * 本轮同步派发已占用并发槽的任务 id。
   * tasksRef 是渲染期快照，批量启动（全部开始/全部重试）时状态还没回流，
   * 需要靠它把「刚派发但尚未渲染」的任务也算进并发占用，避免全部挤过上限。
   */
  const startingSlotsRef = useRef<Set<string>>(new Set());
  /** 任务调度器引用：startTaskDownload 的终态钩子通过它触发排队调度（避免 useCallback 循环依赖） */
  const dispatchRef = useRef<(() => void) | null>(null);
  tasksRef.current = tasks;
  const activeTaskIdRef = useRef<string | null>(null);
  activeTaskIdRef.current = activeTaskId;
  /** 任务 id / DNR 规则 id 计数器 */
  const taskSeq = useRef(0);
  const dnrSeq = useRef(0);
  /** 本扩展页面自身的 tabId（DNR 规则条件用） */
  const pageTabIdRef = useRef<number | null>(null);
  /** 首次「从 storage 恢复任务」是否已完成（完成前不回写，避免空列表覆盖历史记录） */
  const restoredRef = useRef(false);
  /** 持久化写回防抖定时器（分片进度高频更新时合并写入） */
  const persistTimerRef = useRef<number | null>(null);

  // —— 多开保护：同一时间只有一个主实例负责恢复/保存任务记录 ——
  /** 本页是否为主实例（确认前不恢复、不保存，避免多页覆盖记录） */
  const [isPrimary, setIsPrimary] = useState(false);
  /** 非 null：本页为副实例（另一个下载页正在管理任务） */
  const [secondary, setSecondary] = useState<StoreValue["secondary"]>(null);
  /** 本页实例 id（每次加载唯一） */
  const pageInstanceIdRef = useRef("");
  /** 主实例心跳定时器 */
  const ownerHeartbeatRef = useRef<number | null>(null);
  /** 本页是否持有主实例锁 */
  const ownerClaimedRef = useRef(false);
  /** 释放任务缓冲（被接管时中止旧页面的下载，避免与新主实例重复下载） */
  const releaseBuffersRef = useRef<((task: M3u8Task) => void) | null>(null);
  /** 暂停/继续任务（消息监听在 togglePauseTask 定义前注册，用 ref 规避 TDZ） */
  const togglePauseRef = useRef<((id: string) => void) | null>(null);

  /** 等待 G 初始化完成 */
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (G.initSyncComplete && G.initLocalComplete) {
        clearInterval(timer);
        // G 的 sync 配置此时才加载完，补读并发上限（挂载时可能还是默认值）
        setMaxParallelTasks(clampMaxTasks(G.M3u8MaxTasks));
        setReady(true);
      }
    }, 0);
    return () => clearInterval(timer);
  }, []);

  /** 获取扩展页面自身 tabId（DNR 规则条件用） */
  useEffect(() => {
    chrome.tabs.getCurrent(tab => {
      pageTabIdRef.current = tab?.id ?? null;
    });
  }, []);

  /**
   * 多开保护：用 storage 会话锁选举唯一主实例。
   * - 主实例：周期性写心跳，负责恢复/保存任务记录
   * - 副实例：不读写任务记录，页面展示提示，可「前往」或「在此页接管」
   * - 主实例被接管/失效（心跳过期）后由其他页面接替，旧页面收到 storage 变更即停写
   */
  useEffect(() => {
    let cancelled = false;
    const area = pageOwnerArea();
    const instanceId = `p${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    pageInstanceIdRef.current = instanceId;

    /** 写入主实例锁 */
    const claim = (tabId: number | null) => {
      ownerClaimedRef.current = true;
      try {
        area.set({
          [PAGE_OWNER_KEY]: { instanceId, tabId, ts: Date.now() } as PageOwnerInfo
        });
      } catch {
        /* storage 不可用时忽略 */
      }
    };
    const stopHeartbeat = () => {
      if (ownerHeartbeatRef.current != null) {
        window.clearInterval(ownerHeartbeatRef.current);
        ownerHeartbeatRef.current = null;
      }
    };
    const startHeartbeat = (tabId: number | null) => {
      stopHeartbeat();
      ownerHeartbeatRef.current = window.setInterval(
        () => claim(tabId),
        PAGE_OWNER_HEARTBEAT_MS
      );
    };

    const tabPromise = new Promise<number | null>(resolve => {
      try {
        chrome.tabs.getCurrent(tab => resolve(tab?.id ?? null));
      } catch {
        resolve(null);
      }
    });

    tabPromise.then(tabId => {
      if (cancelled) { return; }
      pageTabIdRef.current = tabId;
      // takeover=1：由「在此页接管」或 openParser 兜底新开时带入，跳过选举直接接管
      const takeover = new URL(location.href).searchParams.get("takeover") === "1";
      const becomePrimary = () => {
        claim(tabId);
        setIsPrimary(true);
        setSecondary(null);
        startHeartbeat(tabId);
      };
      try {
        area.get(PAGE_OWNER_KEY, (res: any) => {
          if (cancelled) { return; }
          const owner = res?.[PAGE_OWNER_KEY] as PageOwnerInfo | undefined;
          const alive =
            !!owner &&
            owner.instanceId !== instanceId &&
            Date.now() - (owner.ts || 0) < PAGE_OWNER_STALE_MS;
          if (alive && !takeover) {
            // 已有活跃主实例：本页降级为副实例，只显示提示
            setSecondary({ tabId: owner!.tabId ?? null, takenOver: false });
            return;
          }
          becomePrimary();
        });
      } catch {
        becomePrimary();
      }
    });

    /** 主实例锁变更：被其他页面接管时停止写记录并提示 */
    const onChanged = (changes: any) => {
      if (!(PAGE_OWNER_KEY in changes) || !ownerClaimedRef.current) { return; }
      const next = changes[PAGE_OWNER_KEY].newValue as PageOwnerInfo | undefined;
      if (next && next.instanceId !== pageInstanceIdRef.current) {
        stopHeartbeat();
        ownerClaimedRef.current = false;
        setIsPrimary(false);
        setSecondary({ tabId: next.tabId ?? null, takenOver: true });
        // 旧主实例已被接管：中止本页正在运行的下载，避免两个页面重复下载同一任务
        for (const task of tasksRef.current) {
          releaseBuffersRef.current?.(task);
        }
      }
    };
    chrome.storage.onChanged.addListener(onChanged);

    return () => {
      cancelled = true;
      chrome.storage.onChanged.removeListener(onChanged);
      stopHeartbeat();
      // 页面关闭时释放主实例锁，其他页面可立即接管
      if (ownerClaimedRef.current) {
        ownerClaimedRef.current = false;
        try { area.remove(PAGE_OWNER_KEY); } catch { /* ignore */ }
      }
    };
  }, []);

  /** 在当前页接管任务管理：写入主实例锁并重载，重载后正常恢复任务记录 */
  const takeOverPrimary = useCallback(() => {
    try {
      pageOwnerArea().set({
        [PAGE_OWNER_KEY]: {
          instanceId: pageInstanceIdRef.current,
          tabId: pageTabIdRef.current,
          ts: Date.now()
        } as PageOwnerInfo
      });
    } catch {
      /* ignore */
    }
    const u = new URL(location.href);
    u.searchParams.set("takeover", "1");
    location.replace(u.toString());
  }, []);

  /** 前往正在管理任务的主实例下载页（成功后关闭当前副实例页面） */
  const focusPrimaryPage = useCallback(() => {
    if (secondary?.tabId == null) { return; }
    chrome.tabs.update(secondary.tabId, { active: true }, () => {
      if (!chrome.runtime.lastError) {
        window.close();
      }
    });
  }, [secondary]);

  /** 创建空任务对象（含默认 options 与独立运行时资源） */
  const createTask = useCallback((params: TaskParams): M3u8Task => {
    taskSeq.current += 1;
    return {
      id: `t${Date.now()}_${taskSeq.current}`,
      createdAt: Date.now(),
      url: params.url || "",
      title: params.title,
      fileName: params.fileName,
      tabId: params.tabId,
      initiator: params.initiator,
      requestHeaders: params.requestHeaders ?? {},
      sourcePageUrl: params.tabUrl || "",
      requestId: params.requestId,
      ffmpeg: params.ffmpeg,
      taskId: params.taskId,
      quantity: params.quantity,
      autoDown: params.autoDown,
      state: "idle",
      playlist: null,
      segments: [],
      progress: {
        success: 0,
        total: 0,
        percent: 0,
        buffersize: 0,
        duration: 0
      },
      options: {
        ...defaultDownloadOptions,
        threads: G.M3u8Thread ?? 6,
        mp4: G.M3u8Mp4 ?? false,
        onlyAudio: G.M3u8OnlyAudio ?? false,
        skipDecrypt: G.M3u8SkipDecrypt ?? false,
        streamSaver: G.M3u8StreamSaver ?? false,
        ffmpeg: G.M3u8Ffmpeg ?? false,
        autoClose: params.autoClose ? true : G.M3u8AutoClose ?? false
      },
      tips: "",
      keyInfo: null,
      possibleKeys: [],
      runtime: {
        down: null,
        decryptor: new AESDecryptor(),
        initData: new Map(),
        keyContent: new Map(),
        ctx: undefined,
        autoDownStarted: false,
        lastProgressAt: 0
      }
    };
  }, []);

  /**
   * 从 storage.local 恢复任务记录：
   * 只恢复元数据与状态，不恢复下载缓冲；同一记录的未完成任务（下载中/排队/暂停等）
   * 因缺少内存清单统一恢复为 idle，由用户点击卡片重新下载/从头重试
   */
  const restoreTasks = useCallback(async (): Promise<M3u8Task[]> => {
    let records: PersistedTask[] = [];
    try {
      const res = await chrome.storage.local.get(TASK_STORE_KEY);
      const list = res?.[TASK_STORE_KEY];
      if (Array.isArray(list)) { records = list; }
    } catch {
      return [];
    }
    const result: M3u8Task[] = [];
    for (const r of records) {
      if (!r || !r.url) { continue; }
      const task = createTask({
        url: r.url,
        tabUrl: r.tabUrl,
        title: r.title,
        fileName: r.fileName,
        tabId: r.tabId,
        initiator: r.initiator,
        requestHeaders: r.requestHeaders,
        requestId: r.requestId,
        ffmpeg: r.ffmpeg,
        taskId: r.taskId,
        quantity: r.quantity
      });
      // 沿用原 id 与创建时间，保证列表 key 稳定、先后顺序与展示时间一致
      if (r.id) { task.id = r.id; }
      // 旧记录没有创建时间：保持 0（卡片不展示），避免显示成“恢复时间”造成误判
      task.createdAt = typeof r.createdAt === "number" ? r.createdAt : 0;
      if (r.options) { task.options = { ...task.options, ...r.options }; }
      if (r.progress) { task.progress = { ...task.progress, ...r.progress }; }
      task.tips = r.tips ?? "";
      // 仅终态原样恢复；未完成任务已丢失缓冲与清单，恢复为 idle（等待重新下载）
      task.state =
        r.state === "complete" ? "complete" : r.state === "error" ? "error" : "idle";
      // 结束时间（完成/失败）随记录恢复，用于卡片展示
      if (typeof r.finishedAt === "number") { task.finishedAt = r.finishedAt; }
      // 未完成任务进度已失效：给出明确提示，避免用户以为还能续传
      if (task.state === "idle") {
        task.tips = "页面刷新前该任务未完成，缓冲已丢失，请点击下载或「从头重试」重新开始";
      }
      // 恢复后不自动开始下载，避免打开页面就重新下载一堆任务
      task.autoDown = false;
      result.push(task);
    }
    return result;
  }, [createTask]);

  /** 把任务列表写回 storage.local（只写可序列化字段） */
  const persistTasks = useCallback((list: M3u8Task[]) => {
    const records: PersistedTask[] = list.map(t => ({
      id: t.id,
      createdAt: t.createdAt,
      finishedAt: t.finishedAt,
      tabUrl: t.sourcePageUrl,
      url: t.url,
      title: t.title,
      fileName: t.fileName,
      tabId: t.tabId,
      initiator: t.initiator,
      requestHeaders: t.requestHeaders,
      requestId: t.requestId,
      ffmpeg: t.ffmpeg,
      taskId: t.taskId,
      quantity: t.quantity,
      options: t.options,
      state: t.state,
      progress: t.progress,
      tips: t.tips
    }));
    try {
      // 只保留最新的 N 条记录：列表按加入顺序排列，slice(-N) 即保留最新
      const capped = records.slice(-TASK_RECORD_LIMIT);
      chrome.storage.local.set({ [TASK_STORE_KEY]: capped }, () => {
        // 配额写满等问题会静默失败，这里显式记录，便于排查“刷新后任务没了”
        const err = chrome.runtime.lastError;
        if (err) {
          console.warn("[猫爪] 下载任务记录保存失败：", err.message);
        }
      });
    } catch {
      /* storage 不可用时忽略 */
    }
  }, []);

  /** 更新任务（不可变） */
  const updateTask = useCallback(
    (
      id: string,
      patch:
        | Partial<M3u8Task>
        | ((t: M3u8Task) => Partial<M3u8Task>)
    ) => {
      setTasks(prev =>
        prev.map(t => {
          if (t.id !== id) { return t }
          const raw = typeof patch === "function" ? patch(t) : patch
          const p: Partial<M3u8Task> = { ...raw }
          // 进入终态（完成/失败）自动记录结束时间；离开终态（重试/取消/重新开始）清空
          if (p.state && p.state !== t.state) {
            if (p.state === "complete" || p.state === "error") {
              p.finishedAt = Date.now()
            } else {
              p.finishedAt = undefined
            }
          }
          // 任务状态变化时回写嗅探记录的下载状态（background 持久化 + 广播，驱动侧边栏待办队列）
          if (p.state && p.state !== t.state && t.tabId != null && t.requestId) {
            const mapped = TASK_TO_MEDIA_STATE[p.state]
            if (mapped) {
              try {
                chrome.runtime.sendMessage({
                  Message: "mediaStateChange",
                  tabId: t.tabId,
                  requestId: t.requestId,
                  state: mapped
                })
              } catch { /* SW 未就绪时忽略 */ }
            }
          }
          return { ...t, ...p }
        })
      );
    },
    []
  );

  /** 更新任务单个分片（不可变） */
  const updateTaskSegment = useCallback(
    (id: string, index: number, patch: Partial<SegmentProgress>) => {
      setTasks(prev =>
        prev.map(t => {
          if (t.id !== id) {
            return t;
          }
          const segs = [...t.segments];
          const cur =
            segs[index] ??
            { index, state: "pending", received: 0, total: 0, retryCount: 0 };
          segs[index] = { ...cur, ...patch };
          return { ...t, segments: segs };
        })
      );
    },
    []
  );

  /**
   * 释放任务已下载的分片缓冲与合并上下文（保留密钥缓存）
   * 任务失败/停止/关闭时调用：destroy 会停止下载并清空事件，避免旧回调继续改写状态，
   * 同时让整部视频的 ArrayBuffer 尽快被回收，防止多个任务把渲染进程内存撑爆
   */
  const releaseTaskBuffers = useCallback((task: M3u8Task) => {
    const rt = task.runtime;
    if (rt.down) {
      try {
        rt.down.destroy();
      } catch {
        /* ignore */
      }
      rt.down = null;
    }
    rt.ctx = undefined;
    if (rt.fileStream) {
      try {
        rt.fileStream.close();
      } catch {
        /* ignore */
      }
      rt.fileStream = undefined;
    }
  }, []);
  // 供多开保护（主实例被接管）等在早期定义的回调中调用，避免循环依赖
  releaseBuffersRef.current = releaseTaskBuffers;

  /**
   * 失败任务缓冲保留策略：失败任务默认保留已下载分片并占用并发槽阻塞新任务，
   * 让用户先决定「重下失败项 / 跳过失败并合并 / 关闭」，避免白下 90%。
   * 但所有失败任务合计超过 FAILED_BUFFER_LIMIT 时，从最旧的开始释放缓冲，
   * 被释放的任务标记为需重新下载（不再占用并发槽，队列可继续）。
   * @param keepTaskId 本次新失败的任务 id（优先保留它，除非它自己就超预算）
   */
  const enforceFailedBufferBudget = useCallback(
    (keepTaskId: string) => {
      // 本次失败的任务可能还没同步进 tasksRef，单独把它算进来
      const failed = tasksRef.current.filter(
        t => (t.state === "error" || t.id === keepTaskId) && !!t.runtime.down
      );
      let total = failed.reduce((sum, t) => sum + bufferBytes(t), 0);
      if (total <= FAILED_BUFFER_LIMIT) { return; }
      const release = (t: M3u8Task) => {
        total -= bufferBytes(t);
        releaseTaskBuffers(t);
        updateTask(t.id, { tips: "内存超出预算，已释放缓冲，需重新下载" });
      };
      // 从最旧的开始释放，优先放过本次刚失败的任务
      const ordered = [...failed].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      for (const t of ordered) {
        if (total <= FAILED_BUFFER_LIMIT) { break; }
        if (t.id !== keepTaskId) { release(t); }
      }
      // 单个任务就超预算：连它一起释放，避免唯一一条失败任务把内存撑爆
      const keep = failed.find(t => t.id === keepTaskId);
      if (keep && total > FAILED_BUFFER_LIMIT && keep.runtime.down) { release(keep); }
    },
    [releaseTaskBuffers, updateTask]
  );

  /**
   * 自动关闭下载页：仅当该任务勾选了 autoClose 且本页没有其他未结束任务时才关闭，
   * 避免多任务场景下第一个任务完成就关掉整页、把其他任务一起停掉
   */
  const maybeAutoClose = useCallback((taskId: string) => {
    const task = tasksRef.current.find(t => t.id === taskId);
    if (!task?.options?.autoClose) { return; }
    // 失败但保留数据的任务也算"未结束"：页面自动关闭会把它们的缓冲一起丢掉
    const othersUnfinished = tasksRef.current.some(
      t => t.id !== taskId && t.state !== "complete" && !(t.state === "error" && !isHeldFailure(t))
    );
    if (othersUnfinished) { return; }
    setTimeout(() => window.close(), 300);
  }, []);

  /** 为任务安装请求头会话规则（Referer/Cookie 属 forbidden header，fetch 无法直接设置） */
  const addTaskHeadersRule = useCallback(
    (task: M3u8Task, callback: () => void) => {
      const data = task.requestHeaders ?? {};
      if (!Object.keys(data).length) {
        callback();
        return;
      }
      // 同一任务重复安装规则（重新解析/重试）时先移除旧规则，避免会话规则无限叠加泄漏
      const staleRuleId = task.runtime.dnrRuleId;
      dnrSeq.current += 1;
      const ruleId = DNR_BASE + dnrSeq.current;
      task.runtime.dnrRuleId = ruleId;
      const condition: any = {
        resourceTypes: ["xmlhttprequest", "media", "image"]
      };
      if (pageTabIdRef.current != null) {
        condition.tabIds = [pageTabIdRef.current];
      } else {
        // 无 tab（sidepanel 场景）：限定扩展自身发起的请求（chrome 101+ / firefox 113+）
        if (G.version < 101 || (G.isFirefox && G.version < 113)) {
          callback();
          return;
        }
        condition.initiatorDomains = [
          new URL(chrome.runtime.getURL("")).hostname
        ];
      }
      chrome.declarativeNetRequest.updateSessionRules(
        {
          // 先移除旧规则再添加新规则（removeRuleIds 对不存在的 id 会静默忽略）
          ...(staleRuleId != null ? { removeRuleIds: [staleRuleId] } : {}),
          addRules: [
            {
              id: ruleId,
              priority: dnrSeq.current,
              action: {
                type: "modifyHeaders",
                requestHeaders: Object.keys(data).map(key => ({
                  header: key,
                  operation: "set",
                  value: data[key]
                }))
              },
              condition
            }
          ]
        },
        () => callback()
      );
    },
    []
  );

  /** 移除任务的请求头规则 */
  const removeTaskHeadersRule = useCallback((task: M3u8Task) => {
    if (task.runtime.dnrRuleId == null) {
      return;
    }
    chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [task.runtime.dnrRuleId]
    });
    task.runtime.dnrRuleId = undefined;
  }, []);

  /** 加载任务 AES 密钥（密钥内容缓存到任务运行时） */
  const loadTaskEncryptionKeys = useCallback(
    async (task: M3u8Task, parsed: ParsedPlaylist) => {
      const keyUrls = new Set<string>();
      parsed.fragments.forEach(f => {
        if (f.decryptdata?.uri) {
          keyUrls.add(f.decryptdata.uri);
        }
      });
      for (const keyUrl of keyUrls) {
        if (task.runtime.keyContent.has(keyUrl)) {
          continue;
        }
        try {
          const resp = await fetch(keyUrl);
          const buffer = await resp.arrayBuffer();
          if (buffer.byteLength === 16) {
            task.runtime.keyContent.set(keyUrl, buffer);
            const firstFragment = parsed.fragments.find(
              f => f.decryptdata?.uri === keyUrl
            );
            if (firstFragment) {
              updateTask(task.id, {
                keyInfo: {
                  method: firstFragment.decryptdata.method || "NONE",
                  keyUrl,
                  keyHex: ArrayBufferToHexString(buffer),
                  keyBase64: ArrayBufferToBase64(buffer),
                  iv: firstFragment.decryptdata.iv
                    ? "0x" +
                      ArrayBufferToHexString(firstFragment.decryptdata.iv.buffer)
                    : ""
                }
              });
            }
          }
        } catch (e) {
          updateTask(task.id, { tips: "Key download failed" });
        }
      }
    },
    [updateTask]
  );

  /** 解析任务的 m3u8 文本内容 */
  const parseTaskText = useCallback(
    async (task: M3u8Task, text: string, baseUrlVal: string) => {
      updateTask(task.id, { state: "parsing" });
      try {
        const result = m3u8Parser(text, baseUrlVal);
        const totalDuration = result.totalDuration;
        let estimateFileSize = 0;
        if (!result.live && result.fragments.length > 0) {
          estimateFileSize = await estimateSize(result.fragments, {});
        }
        const parsed: ParsedPlaylist = {
          fragments: result.fragments,
          m3u8Content: text,
          totalDuration,
          isEncrypted: result.isEncrypted,
          isSampleAES: result.isSampleAES,
          live: result.live,
          levels: [],
          audioTracks: [],
          subtitleTracks: [],
          url: baseUrlVal,
          currentLevel: -1,
          estimateFileSize
        };
        // 初始化分片状态
        const initSegs: SegmentProgress[] = parsed.fragments.map((f, i) => ({
          index: i,
          state: "pending",
          received: 0,
          total: 0,
          url: f.url,
          retryCount: 0
        }));
        updateTask(task.id, {
          playlist: parsed,
          segments: initSegs,
          state: "parsed"
        });
        // 加载加密密钥
        if (parsed.isEncrypted) {
          await loadTaskEncryptionKeys(task, parsed);
        }
      } catch (e: any) {
        updateTask(task.id, { state: "error", tips: String(e?.message ?? e) });
      }
    },
    [updateTask, loadTaskEncryptionKeys]
  );

  /** 拉取并解析任务的 m3u8（安装该任务的请求头规则后 fetch，带超时保护） */
  const parseTaskUrl = useCallback(
    async (task: M3u8Task, m3u8Url: string) => {
      updateTask(task.id, { state: "parsing", tips: "" });
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), PARSE_TIMEOUT_MS);
      try {
        // 先安装该任务的请求头规则（保持到任务结束），再发起解析请求
        await new Promise<void>(resolve => addTaskHeadersRule(task, resolve));
        const resp = await fetch(m3u8Url, {
          headers: task.requestHeaders ?? {},
          signal: controller.signal
        });
        if (!resp.ok) {
          // 非 2xx 响应（如 403 空响应）直接抛错，避免把空正文静默解析成「0 个文件」
          throw new Error(`HTTP ${resp.status}`);
        }
        const text = await resp.text();
        await parseTaskText(task, text, m3u8Url);
      } catch (e: any) {
        // 超时被中止时给出明确原因，避免任务永久停在「解析中」
        const tips = e?.name === "AbortError"
          ? "解析超时（30 秒无响应），可点重试重新解析"
          : String(e?.message ?? e);
        updateTask(task.id, { state: "error", tips });
      } finally {
        window.clearTimeout(timer);
      }
    },
    [addTaskHeadersRule, parseTaskText, updateTask]
  );

  /**
   * 启动指定任务的下载（自定义密钥/IV/流式等以任务自身 options 为准）
   * @param fromQueue true=由调度器按队首启动（排队任务直接开跑，不再重新排队）
   * 并发已满、或已有更早加入的排队任务时进入排队，保证「先加入先下载」的 FIFO 顺序
   */
  const startTaskDownload = useCallback(
    async (task: M3u8Task, fromQueue = false) => {
      const playlist = task.playlist;
      const options = task.options;
      const rt = task.runtime;
      if (!playlist || !playlist.fragments.length) {
        return;
      }
      // 任务级排队：并发槽（下载中/合并中 + 保留数据的失败任务）达到上限时转入排队。
      // 加上本轮同步派发中、尚未回流到 tasksRef 的任务数，批量启动时才不会一起挤过上限
      const running = occupiedSlots(tasksRef.current) + startingSlotsRef.current.size;
      // 队列里已有更早加入的任务：即使还有空位也不插队，交给调度器按顺序补位
      const olderWaiting = !fromQueue && tasksRef.current.some(
        t => t.id !== task.id && t.state === "queued"
      );
      if (running >= maxParallelTasks || olderWaiting) {
        // 槽位被"失败待处理"的任务占满时给出明确原因，避免用户以为任务卡住
        const blockedByFailure = running >= maxParallelTasks &&
          tasksRef.current.some(t => isHeldFailure(t));
        updateTask(task.id, {
          state: "queued",
          tips: blockedByFailure ? "等待处理失败的下载后自动开始" : ""
        });
        // 广播排队状态：侧边栏资源行显示「等待下载」，用户能区分在排队还是没开始
        if (task.requestId) {
          broadcastProgress({ type: "queued", requestId: task.requestId });
        }
        // 还有空位时立即按顺序启动队首，避免队列停滞
        if (running < maxParallelTasks) {
          dispatchRef.current?.();
        }
        return;
      }
      // 先记入本轮占用再改状态：等下一次渲染后 tasksRef 已反映 downloading，届时释放占位
      startingSlotsRef.current.add(task.id);
      setTimeout(() => { startingSlotsRef.current.delete(task.id); }, 0);
      updateTask(task.id, { state: "downloading", tips: "" });
      // 启动/重新开始时重置看门狗计时
      rt.lastProgressAt = Date.now();
      // 下载启动即向侧边栏广播 downloading，资源行按钮立即切换为暂停态
      if (task.requestId) {
        broadcastProgress({
          type: "downloading",
          requestId: task.requestId,
          totalCount: playlist.fragments.length
        });
      }
      try {
        // 处理自定义密钥
        if (options.customKey) {
          let customKey = options.customKey.trim();
          if (isHexKey(customKey)) {
            customKey = HexStringToArrayBuffer(customKey);
          } else if (
            customKey.length === 24 &&
            customKey.slice(-2) === "=="
          ) {
            customKey = Base64ToArrayBuffer(customKey);
          } else if (/^http[s]*:\/\/.+/i.test(customKey)) {
            try {
              const resp = await fetch(customKey);
              customKey = await resp.arrayBuffer();
            } catch {
              updateTask(task.id, { tips: "Key download failed" });
              return;
            }
          } else {
            updateTask(task.id, { tips: "Incorrect key" });
            return;
          }
          rt.keyContent.forEach((_, key) => {
            rt.keyContent.set(key, customKey);
          });
        }
        // 自定义 IV
        if (options.customIV) {
          const iv = StringToUint8Array(options.customIV);
          playlist.fragments.forEach(f => {
            if (f.decryptdata) {
              f.decryptdata.iv = iv;
            }
          });
        }
        // 流式下载
        if (options.streamSaver) {
          rt.fileStream = createStreamSaver(
            playlist.fragments[0].url,
            options.mp4
          );
        }
        const ctx = {
          fragments: playlist.fragments,
          initData: rt.initData,
          keyContent: rt.keyContent,
          decryptor: rt.decryptor,
          skipDecrypt: options.skipDecrypt,
          requestHeaders: task.requestHeaders ?? {},
          requestId: task.requestId ?? undefined,
          title: task.title ?? undefined,
          fileName: task.fileName ?? undefined,
          m3u8Url: task.url ?? undefined,
          ffmpegAction: task.ffmpeg ?? undefined,
          taskId: task.taskId ?? undefined,
          quantity: task.quantity ? parseInt(task.quantity) : undefined,
          isSendFfmpeg: false
        };
        // 保存上下文：forceMerge（跳过失败分片强制合并）时复用
        rt.ctx = ctx;
        const down = await downloadM3u8(ctx, options, {
          onSegmentProgress: p => {
            // 收到字节进度即续命，看门狗只处理真正“一个字节都没有”的挂起
            rt.lastProgressAt = Date.now();
            updateTaskSegment(task.id, p.index, {
              state: "downloading",
              received: p.received,
              total: p.total
            });
          },
          onSegmentComplete: (index, success, total) => {
            rt.lastProgressAt = Date.now();
            updateTaskSegment(task.id, index, {
              state: "success",
              received: 1,
              total: 1,
              retryCount: 0
            });
            updateTask(task.id, t => ({
              progress: {
                ...t.progress,
                success,
                total,
                percent: total ? Math.floor((success / total) * 100) : 0
              }
            }));
          },
          onSegmentError: (index, error) => {
            updateTaskSegment(task.id, index, { state: "error", error });
          },
          // 全部分片到达终态但存在失败分片：allCompleted 不会触发，任务在此进入 error 终态
          // （updateTask 拦截器自动回写嗅探记录 error → 侧边栏标红保留）
          onFinishWithError: (failCount, success, total) => {
            // 只失败极少数分片（且已下载数据足够多）：直接跳过失败分片合并，算作下载成功，
            // 避免为 1~2 个坏分片白白放弃 95%+ 的数据、还要用户手动处理。
            // 注意：不能排除 options.ffmpeg —— 默认设置就开着 FFmpeg，且 mergeTs 的 ffmpeg 路径
            // 同样会先过滤失败分片产生的空 buffer，跳过后合并是安全的；流式下载已直写磁盘，只能排除
            const ratio = total > 0 ? success / total : 0;
            const canAutoMerge =
              !options.streamSaver && !!rt.ctx && down.success > 0 &&
              failCount <= AUTO_SKIP_MERGE_MAX_FAILED && ratio > AUTO_SKIP_MERGE_MIN_RATIO;
            if (canAutoMerge) {
              updateTask(task.id, {
                state: "merging",
                tips: `已跳过 ${failCount} 个失败分片，正在合并…`
              });
              if (rt.ctx.requestId) {
                broadcastProgress({
                  type: "merging",
                  requestId: rt.ctx.requestId,
                  success,
                  totalCount: total
                });
              }
              // mergeTs 已过滤 buffer 空洞（失败分片）；落盘成功才算完成
              mergeTs(down, rt.ctx, { ...options, autoClose: false }, undefined, (ok, error) => {
                if (ok) {
                  updateTask(task.id, {
                    state: "complete",
                    tips: `已跳过 ${failCount} 个失败分片，下载完成`
                  });
                  if (task.requestId) {
                    broadcastProgress({ type: "complete", requestId: task.requestId });
                  }
                  maybeAutoClose(task.id);
                } else {
                  updateTask(task.id, {
                    state: "error",
                    tips: `${i18n.saveFailed || "保存失败"}：${error || "unknown"}`
                  });
                  releaseTaskBuffers(task);
                }
                dispatchRef.current?.();
              });
              return;
            }
            updateTask(task.id, {
              state: "error",
              tips: `${i18n.downloadFailed}（${i18n.segments || "分片"} ${failCount}/${total}）· 已保留已下载数据，处理前不会开始新任务`
            });
            // 保留本任务已下载的分片缓冲（占用并发槽阻塞队列），让用户先决定
            // 「重下失败项 / 跳过失败并合并 / 关闭」；仅当失败任务合计超出内存预算时才释放最旧的
            enforceFailedBufferBudget(task.id);
            // 失败释放并发额度：启动排队中的下一个任务
            dispatchRef.current?.();
          },
          // 自动重试窗口内：分片回到下载中状态并展示重试次数，不标红
          onSegmentRetry: (index, retryCount, maxRetry) => {
            updateTaskSegment(task.id, index, {
              state: "downloading",
              retryCount,
              maxRetry,
              error: undefined
            });
          },
          onAllCompleted: buffer => {
            updateTask(task.id, { state: "merging" });
            if (rt.fileStream) {
              rt.fileStream.close();
              rt.fileStream = undefined;
              updateTask(task.id, { state: "complete" });
              broadcastProgress({
                type: "complete",
                requestId: task.requestId ?? undefined
              });
              // 释放并发额度：启动排队中的下一个任务
              dispatchRef.current?.();
              // 本页所有任务都结束后才自动关闭（多任务场景不能单个完成就关页）
              maybeAutoClose(task.id);
            } else {
              // 以浏览器真实落盘终态为准：成功 → complete；失败 → error（释放缓冲，改用从头重试）
              // autoClose 交给任务列表统一判断，避免单个任务完成就关闭整页、误杀其他任务
              mergeTs(down, ctx, { ...options, autoClose: false }, undefined, (ok, error) => {
                if (ok) {
                  updateTask(task.id, { state: "complete" });
                  maybeAutoClose(task.id);
                } else {
                  updateTask(task.id, {
                    state: "error",
                    tips: `${i18n.saveFailed || "保存失败"}：${error || "unknown"}`
                  });
                  releaseTaskBuffers(task);
                }
                // 释放并发额度：启动排队中的下一个任务
                dispatchRef.current?.();
              });
            }
          },
          onProgress: (success, total, buffersize, duration) => {
            rt.lastProgressAt = Date.now();
            updateTask(task.id, {
              progress: {
                success,
                total,
                buffersize,
                duration,
                percent: total ? Math.floor((success / total) * 100) : 0
              }
            });
            // 分片进度实时广播给侧边栏（资源行按钮三态与进度填充依赖此消息）
            if (task.requestId) {
              broadcastProgress({
                type: "downloading",
                requestId: task.requestId,
                success,
                totalCount: total,
                buffersize
              });
            }
          }
        });
        rt.down = down;
        // 范围处理
        let startIdx = 0;
        let endIdx = playlist.fragments.length;
        if (typeof options.rangeStart === "number") {
          startIdx = Math.max(0, options.rangeStart - 1);
        }
        if (typeof options.rangeEnd === "number" && options.rangeEnd > 0) {
          endIdx = options.rangeEnd;
        }
        down.start(startIdx, endIdx);
      } catch (e: any) {
        updateTask(task.id, { state: "error", tips: String(e?.message ?? e) });
        releaseTaskBuffers(task);
        // 失败释放并发额度：启动排队中的下一个任务
        dispatchRef.current?.();
      }
    },
    [updateTask, updateTaskSegment, releaseTaskBuffers, enforceFailedBufferBudget, maybeAutoClose, maxParallelTasks]
  );

  /**
   * 卡死看门狗：下载中的任务超过 STALL_TIMEOUT_MS 没有任何字节进度 → 判定挂起，
   * 中止请求、释放缓冲并标记失败（可从头重试），同时释放并发名额启动排队任务
   */
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = Date.now();
      for (const task of tasksRef.current) {
        if (task.state !== "downloading") { continue; }
        const rt = task.runtime;
        if (!rt.down || !rt.lastProgressAt) { continue; }
        if (now - rt.lastProgressAt < STALL_TIMEOUT_MS) { continue; }
        updateTask(task.id, {
          state: "error",
          tips: "下载长时间无进度，已自动中止（可重试失败项或跳过失败并合并）"
        });
        // 只中止挂起的请求，保留已下载分片缓冲，让「重下失败项 / 跳过失败并合并」仍可用
        rt.down?.stop();
        enforceFailedBufferBudget(task.id);
        dispatchRef.current?.();
      }
      // 暂停任务仍保留整部视频缓冲，累计超限时按创建时间从旧到新释放，避免内存无限增长
      const paused = tasksRef.current
        .filter(t => t.state === "paused" && t.runtime.down && t.progress.buffersize > 0)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      let pausedBytes = paused.reduce((sum, t) => sum + t.progress.buffersize, 0);
      /** 有暂停任务因超预算被释放（并发槽随之空出），需要补位排队任务 */
      let pausedReleased = false;
      for (const task of paused) {
        if (pausedBytes <= PAUSED_BUFFER_LIMIT) { break; }
        pausedBytes -= task.progress.buffersize;
        updateTask(task.id, {
          state: "idle",
          tips: "暂停任务占用内存过多，已自动释放缓冲，需重新下载"
        });
        releaseTaskBuffers(task);
        pausedReleased = true;
      }
      if (pausedReleased) { dispatchRef.current?.(); }
    }, STALL_CHECK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [updateTask, releaseTaskBuffers, enforceFailedBufferBudget]);

  /** 每任务 autoDown：解析完成且该任务带 autoDown 标记时自动启动下载 */
  useEffect(() => {
    for (const task of tasks) {
      if (
        task.autoDown &&
        !task.runtime.autoDownStarted &&
        task.state === "parsed" &&
        task.playlist?.fragments?.length
      ) {
        task.runtime.autoDownStarted = true;
        startTaskDownload(task);
      }
    }
  }, [tasks, startTaskDownload]);

  /** 任务调度：并发额度未满时按任务加入顺序（FIFO）补齐所有空槽 */
  const dispatchQueuedTasks = () => {
    const list = tasksRef.current;
    const running = occupiedSlots(list);
    if (running >= maxParallelTasks) { return; }
    // 一次补齐全部空槽：并发上限被调大后能立刻把排队任务拉起来
    const slots = maxParallelTasks - running;
    const queued = list.filter(t => t.state === "queued");
    for (const t of queued.slice(0, slots)) {
      startTaskDownload(t, true);
    }
  };
  dispatchRef.current = dispatchQueuedTasks;

  /** 修改任务级并发上限：写入设置项并立即补位排队任务 */
  const updateMaxParallelTasks = useCallback((value: number) => {
    const next = clampMaxTasks(value);
    setMaxParallelTasks(next);
    try { chrome.storage.sync.set({ M3u8MaxTasks: next }); } catch { /* ignore */ }
    setTimeout(() => dispatchRef.current?.(), 0);
  }, []);

  /**
   * 修改单任务分片并发：写入设置项并立即生效
   * 1. 进行中的下载器直接改 thread，后续分片按新并发派发
   * 2. 任务 options 一并更新，重下/重解析时沿用新值（新建任务本来就读取 G.M3u8Thread）
   */
  const updateThreadCount = useCallback((value: number) => {
    const next = clampThreads(value);
    setThreadCount(next);
    // 同步更新全局设置，保证紧接着新建的任务也用新值（storage 变更事件是异步的）
    G.M3u8Thread = next;
    try { chrome.storage.sync.set({ M3u8Thread: next }); } catch { /* ignore */ }
    for (const t of tasksRef.current) {
      if (t.runtime?.down) {
        try { t.runtime.down.thread = next; } catch { /* ignore */ }
      }
    }
    setTasks(prev => prev.map(t => (
      t.options?.threads === next ? t : { ...t, options: { ...t.options, threads: next } }
    )));
  }, []);

  /** 设置页修改并发上限/分片并发时同步生效（下载页常开） */
  useEffect(() => {
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== "sync") { return; }
      if (changes.M3u8MaxTasks) {
        setMaxParallelTasks(clampMaxTasks(changes.M3u8MaxTasks.newValue));
        setTimeout(() => dispatchRef.current?.(), 0);
      }
      if (changes.M3u8Thread) {
        setThreadCount(clampThreads(changes.M3u8Thread.newValue));
      }
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, []);

  // 标签页标题汇总：下载中显示「下载中 n · 完成/总数」，否则显示「下载完成 完成/总数」；
  // 无任务时恢复纯页面标题（用户在浏览器标签上即可掌握整体进度）
  useEffect(() => {
    const total = tasks.length;
    if (!total) {
      document.title = String(i18n.titleM3U8 ?? "Cat Catch");
      return;
    }
    const done = tasks.filter(t => t.state === "complete").length;
    const running = tasks.filter(
      t => t.state === "downloading" || t.state === "merging"
    ).length;
    const prefix =
      running > 0
        ? `${i18n.downloadingShort} ${running} · ${done}/${total} - `
        : `${i18n.downloadComplete} ${done}/${total} - `;
    document.title = prefix + String(i18n.titleM3U8 ?? "Cat Catch");
  }, [tasks]);

  /**
   * 首次加载：先恢复持久化的任务记录，再处理 URL 参数任务，最后清理 URL 参数。
   * 清理参数的目的一句：任务已被用户删除后，刷新/重开页面不会再被旧 URL 参数重建（删除要永久生效）
   */
  useEffect(() => {
    // 副实例不恢复任务记录：任务只由主实例管理，避免多页各自持有一份并互相覆盖
    if (!ready || !isPrimary) {
      return;
    }
    let cancelled = false;
    (async () => {
      const restored = await restoreTasks();
      if (cancelled) { return; }
      let list = restored;
      let urlTask: M3u8Task | null = null;
      // URL 参数任务：与已恢复任务重复（同 requestId 或同 URL）时忽略，避免刷新后出现重复卡片
      const dup = url
        ? restored.find(t =>
          (requestId != null && t.requestId != null && String(t.requestId) === String(requestId)) ||
          (t.url && t.url === url)
        )
        : null;
      if (url && !dup) {
        urlTask = createTask({
          url,
          tabUrl,
          requestHeaders,
          requestId,
          title,
          fileName,
          tabId,
          initiator,
          ffmpeg,
          taskId,
          quantity,
          autoDown,
          autoClose
        });
        list = [...restored, urlTask];
      }
      setTasks(list);
      // 恢复完成，允许后续任务变更写回 storage
      restoredRef.current = true;
      if (urlTask) {
        // 任务已入列后再解析（updateTask 基于最新列表）；不默认展开，由用户点击卡片展开
        parseTaskUrl(urlTask, url as string);
      }
      // 清理 URL 查询参数（保留路径）：后续刷新不再用旧参数重建任务
      if (location.search) {
        history.replaceState(null, "", location.pathname);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, isPrimary]);

  /** 任务变更持久化：防抖写回 storage.local（关闭/刷新页面后由 restoreTasks 恢复） */
  useEffect(() => {
    // 只有主实例写回；被接管后立即停止，避免覆盖新主实例的记录
    if (!ready || !restoredRef.current || !isPrimary) { return; }
    if (persistTimerRef.current) {
      window.clearTimeout(persistTimerRef.current);
    }
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null;
      persistTasks(tasksRef.current);
    }, 2000);
    return () => {
      if (persistTimerRef.current) {
        window.clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
    };
  }, [ready, tasks, persistTasks, isPrimary]);

  /** 追加任务并自动解析（m3u8AddTask 消息入口），返回任务 id */
  const addTask = useCallback(
    async (params: TaskParams): Promise<string> => {
      // 防重：同 requestId（同一嗅探记录）或同 URL 的现存任务 → 忽略推送，直接返回已有任务
      const dup = tasksRef.current.find(t =>
        (params?.requestId != null && t.requestId != null && String(t.requestId) === String(params.requestId)) ||
        (params?.url && t.url && t.url === params.url)
      );
      if (dup) { return dup.id; }
      const task = createTask(params ?? {});
      setTasks(prev => [...prev, task]);
      // 不默认展开任务详情（含首个任务）：统一折叠，由用户点击卡片展开
      if (task.url) {
        parseTaskUrl(task, task.url);
      } else {
        updateTask(task.id, { state: "parsed" });
      }
      return task.id;
    },
    [createTask, parseTaskUrl, updateTask]
  );

  /**
   * 手动同步：拉 background cacheData 全量，把尚未关联任务的 m3u8 嗅探记录补为新任务
   * （不自动下载，仅解析播放列表），返回补齐的任务数；两端数据不一致时兜底
   */
  const syncTasks = useCallback(async (): Promise<number> => {
    let data: any = null;
    try {
      data = await sendMessage({ Message: "getAllData" });
    } catch { /* SW 未就绪 */ }
    if (!data) { return 0; }
    let added = 0;
    for (const tabId of Object.keys(data)) {
      const list = data[tabId];
      if (!Array.isArray(list)) { continue; }
      for (const item of list) {
        if (!item?.requestId || !item?.url) { continue; }
        // 只补 m3u8 类型记录（本页只处理 m3u8）
        if (!isM3U8(item)) { continue; }
        // 已有同 requestId 的任务则跳过
        if (tasksRef.current.some(t => t.requestId && String(t.requestId) === String(item.requestId))) { continue; }
        added++;
        addTask({
          url: item.url,
          requestHeaders: item.requestHeaders,
          requestId: String(item.requestId),
          title: item.title,
          fileName: item.title,
          tabId: Number(tabId)
        });
      }
    }
    return added;
  }, [addTask]);

  /** 监听 popup 的追加任务消息 */
  useEffect(() => {
    const listener = (
      msg: any,
      sender: any,
      sendResponse: (resp: any) => void
    ) => {
      if (msg?.Message === "m3u8AddTask" && msg.params) {
        // 已存在的任务（同 requestId / 同 URL）不再追加，回传 duplicate + state 供调用方提示
        const p = msg.params;
        const dup = tasksRef.current.find(t =>
          (p?.requestId != null && t.requestId != null && String(t.requestId) === String(p.requestId)) ||
          (p?.url && t.url && t.url === p.url)
        );
        if (dup) {
          sendResponse({ ok: true, id: dup.id, duplicate: true, state: dup.state });
          return true;
        }
        addTask(msg.params).then(id => sendResponse({ ok: true, id }));
        // 异步 sendResponse，保持消息通道
        return true;
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [addTask]);

  /** 获取当前查看的任务 */
  const getActiveTask = useCallback(
    (): M3u8Task | undefined =>
      tasksRef.current.find(t => t.id === activeTaskIdRef.current),
    []
  );

  /** 从表单解析 URL：创建新任务并解析 */
  const parseUrl = useCallback(
    async (m3u8Url: string, requestHeaders?: any) => {
      const task = createTask({
        url: m3u8Url,
        requestHeaders: requestHeaders ?? {},
        tabId: pageTabIdRef.current ?? undefined
      });
      setTasks(prev => [...prev, task]);
      await parseTaskUrl(task, m3u8Url);
    },
    [createTask, parseTaskUrl]
  );

  /** 从表单解析 m3u8 文本：创建新任务 */
  const parseText = useCallback(
    async (text: string, baseUrlVal: string = "") => {
      const task = createTask({});
      setTasks(prev => [...prev, task]);
      await parseTaskText(task, text, baseUrlVal);
    },
    [createTask, parseTaskText]
  );

  /** 关闭并移除任务（下载中先停止，同时移除其请求头规则）
   * @param id 任务 id
   * @param skipSync true=不反向同步（由「侧边栏删除资源」触发的关闭，避免回环）；
   *                 默认用户主动删任务 → 发 deleteMedia 让侧边栏对应资源同步消失
   */
  const closeTask = useCallback(
    (id: string, skipSync = false) => {
      const task = tasksRef.current.find(t => t.id === id);
      // 关闭前先判断是否占用并发槽（关闭会释放运行时，isHeldFailure 之后就为 false 了）
      const wasOccupying = !!task && (
        task.state === "downloading" ||
        task.state === "merging" ||
        task.state === "paused" ||
        isHeldFailure(task)
      );
      if (task) {
        // 关闭即释放缓冲：销毁下载器、清空合并上下文与流式写入器
        releaseTaskBuffers(task);
        removeTaskHeadersRule(task);
        // 反向同步：从侧边栏列表与 background 缓存中删除关联资源
        // （仅有关联 requestId 的任务参与；自定义解析任务无关联，跳过）
        if (!skipSync && task.requestId && task.tabId) {
          sendMessage({ Message: "deleteMedia", tabId: task.tabId, requestId: task.requestId });
        }
      }
      // 函数式 updater：监听器一次关闭多个任务时基于最新列表过滤，互不覆盖
      setTasks(prev => prev.filter(t => t.id !== id));
      // 当前展开的任务被关闭时收起详情（不自动展开其他任务）
      if (activeTaskIdRef.current === id) {
        setActiveTaskId(null);
      }
      // 关闭占用槽位的任务（含失败待处理）后释放并发额度：启动排队中的下一个任务
      if (wasOccupying) {
        setTimeout(() => dispatchRef.current?.(), 0);
      }
    },
    [removeTaskHeadersRule, releaseTaskBuffers]
  );

  /** 清空：停止并关闭全部任务（不联动删除侧边栏资源行，数据清空走侧边栏自己的入口） */
  const closeAllTasks = useCallback(() => {
    for (const t of tasksRef.current) {
      // 先释放缓冲再移除任务，避免多个任务同时持有整部视频的内存
      releaseTaskBuffers(t);
      removeTaskHeadersRule(t);
    }
    setTasks([]);
    setActiveTaskId(null);
  }, [removeTaskHeadersRule, releaseTaskBuffers]);

  /**
   * 监听侧边栏消息：仅同步「暂停/继续」操作。
   * 侧边栏删除/清空嗅探记录（MediaDataDeleted/MediaDataCleared）不再关闭下载任务——
   * 下载页是任务唯一归属，任务只能由用户在本页删除，避免侧边栏清空把下载记录一起清掉
   */
  useEffect(() => {
    const onMessage = (msg: any) => {
      if (!msg) { return; }
      // 侧边栏资源行按钮：切换对应任务的暂停/继续（按 requestId 匹配）
      if (msg.Message === "m3u8TogglePause" && msg.requestId != null) {
        const t = tasksRef.current.find(
          t => t.requestId != null && String(t.requestId) === String(msg.requestId)
        );
        if (t) { togglePauseRef.current?.(t.id); }
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    return () => chrome.runtime.onMessage.removeListener(onMessage);
  }, []);

  /** 更新当前任务的下载选项 */
  const updateOptions = useCallback(
    (patch: Partial<DownloadOptions>) => {
      const task = getActiveTask();
      if (task) {
        updateTask(task.id, t => ({ options: { ...t.options, ...patch } }));
      }
    },
    [getActiveTask, updateTask]
  );

  /** 启动当前任务的下载（恢复自持久化的任务没有内存清单，先重新解析再自动开始） */
  const startDownload = useCallback(async () => {
    const task = getActiveTask();
    if (!task) { return; }
    if (!task.playlist?.fragments?.length) {
      // 解析中不重复触发
      if (task.state === "parsing") { return; }
      if (task.url) {
        task.runtime.autoDownStarted = false;
        updateTask(task.id, { autoDown: true, tips: "" });
        parseTaskUrl(task, task.url);
      } else {
        updateTask(task.id, { state: "error", tips: "缺少 m3u8 地址，无法下载" });
      }
      return;
    }
    await startTaskDownload(task);
  }, [getActiveTask, parseTaskUrl, startTaskDownload, updateTask]);

  /** 停止当前任务下载 */
  const stopDownload = useCallback(() => {
    const task = getActiveTask();
    if (!task) {
      return;
    }
    // 停止后释放已下载缓冲（停止不支持断点续传，重新开始都是一次完整下载）
    releaseTaskBuffers(task);
    updateTask(task.id, { state: "idle" });
    // 停止后向侧边栏广播，资源行按钮从暂停态恢复为下载图标
    if (task.requestId) {
      broadcastProgress({ type: "stopped", requestId: task.requestId });
    }
    // 停止释放了并发额度：按 FIFO 补位启动排队中的任务
    setTimeout(() => dispatchRef.current?.(), 0);
  }, [getActiveTask, releaseTaskBuffers, updateTask]);

  /** 切换任务暂停/继续：中止进行中请求、停止派发（已下载分片保留）或恢复派发；
   *  同时向侧边栏广播 paused/resumed 进度，资源行按钮同步切换 */
  const togglePauseTask = useCallback((id: string) => {
    const t = tasksRef.current.find(t => t.id === id);
    if (!t || !t.runtime.down) {
      return;
    }
    if (t.state === "downloading") {
      t.runtime.down.pause();
      updateTask(t.id, { state: "paused" });
      if (t.requestId) {
        broadcastProgress({ type: "paused", requestId: t.requestId });
      }
    } else if (t.state === "paused") {
      t.runtime.down.resume();
      // 恢复时重置看门狗计时，避免暂停期间累计的“无进度”误判
      t.runtime.lastProgressAt = Date.now();
      updateTask(t.id, { state: "downloading" });
      if (t.requestId) {
        broadcastProgress({ type: "resumed", requestId: t.requestId });
      }
    }
  }, [updateTask]);
  // 供消息监听（定义在更早位置）调用
  togglePauseRef.current = togglePauseTask;

  /** 停止所有进行中的任务（下载中/合并中）：列表视图「全部停止」入口 */
  const stopAllDownload = useCallback(() => {
    for (const task of tasksRef.current) {
      // 排队中的任务也一并取消，否则「全部停止」后仍会自动排上来
      if (task.state !== "downloading" && task.state !== "merging" && task.state !== "queued") {
        continue;
      }
      releaseTaskBuffers(task);
      updateTask(task.id, { state: "idle" });
      // 停止后向侧边栏广播，资源行按钮从暂停态恢复为下载图标
      if (task.requestId) {
        broadcastProgress({ type: "stopped", requestId: task.requestId });
      }
    }
  }, [releaseTaskBuffers, updateTask]);

  /** 重试当前任务的单个分片 */
  const retrySegment = useCallback(
    (index: number) => {
      const task = getActiveTask();
      const down = task?.runtime.down;
      if (!task || !down) {
        return;
      }
      // 停止/完成/失败状态下 downloader() 会直接返回，需先重置状态
      if (down.state === "abort" || down.state === "done" || down.state === "error") {
        down.state = "waiting";
      }
      updateTaskSegment(task.id, index, {
        state: "downloading",
        error: undefined
      });
      down.downloader(index);
    },
    [getActiveTask, updateTaskSegment]
  );

  /** 一键重试当前任务的所有失败分片 */
  const retryAllErrors = useCallback(() => {
    const task = getActiveTask();
    const down = task?.runtime.down;
    if (!task || !down) {
      return;
    }
    const errorSegs = task.segments.filter(s => s.state === "error");
    if (!errorSegs.length) {
      return;
    }
    // 停止/完成/失败状态下 downloader() 会直接返回，需先重置状态
    if (down.state === "abort" || down.state === "done" || down.state === "error") {
      down.state = "waiting";
    }
    // 重新开跑：重置看门狗计时，避免沿用在失败态停留期间累计的“无进度”时间
    task.runtime.lastProgressAt = Date.now();
    updateTask(task.id, { state: "downloading", tips: "" });
    errorSegs.forEach(s => {
      updateTaskSegment(task.id, s.index, {
        state: "downloading",
        error: undefined
      });
      down.downloader(s.index);
    });
  }, [getActiveTask, updateTask, updateTaskSegment]);

  /**
   * 从头重试指定任务（卡片级入口，不依赖展开态）：
   * 下载长时间无进度/卡死、合并卡住等无法靠续传恢复的场景使用。
   * 1. 中止当前下载器并释放已下载缓冲（挂起的请求随之取消）
   * 2. 清空运行时缓存与已下载进度，保留已获取的密钥缓存
   * 3. 移除旧请求头规则后重新解析 m3u8（优先按 URL 重拉，表单粘贴文本任务复用原文）
   * 4. 解析完成后由 autoDown 自动开始完整下载
   */
  const restartTask = useCallback(
    (taskId: string) => {
      const task = tasksRef.current.find(t => t.id === taskId);
      if (!task) {
        return;
      }
      const rt = task.runtime;
      // 记录兜底解析所需的原始文本与 baseUrl（通过「粘贴文本」创建的任务没有 url）
      const m3u8Content = task.playlist?.m3u8Content;
      const baseUrlVal = task.playlist?.url ?? task.url;
      // 1. 中止当前下载器并释放缓冲/流式写入器
      releaseTaskBuffers(task);
      // 2. 清空运行时缓存（initSegment），密钥缓存保留避免重复拉取
      rt.initData.clear();
      rt.autoDownStarted = false;
      // 3. 移除旧请求头规则，parseTaskUrl 会按当前任务重新安装
      removeTaskHeadersRule(task);
      // 4. 重置状态、分片与进度，并标记解析完成后自动开始下载
      updateTask(task.id, {
        state: "parsing",
        tips: "",
        autoDown: true,
        playlist: null,
        segments: [],
        progress: { success: 0, total: 0, percent: 0, buffersize: 0, duration: 0 },
        keyInfo: null
      });
      // 5. 从头解析：优先按 URL 重新拉取清单（可拿到最新分片地址），无 URL 时复用原始文本
      if (task.url) {
        parseTaskUrl(task, task.url);
      } else if (m3u8Content) {
        parseTaskText(task, m3u8Content, baseUrlVal);
      } else {
        updateTask(task.id, {
          state: "error",
          tips: "无法重新解析：缺少 m3u8 地址"
        });
        return;
      }
      // 释放并发额度：让排队任务有机会补位（重试任务重新启动时还会再派发）
      dispatchRef.current?.();
    },
    [parseTaskText, parseTaskUrl, releaseTaskBuffers, removeTaskHeadersRule, updateTask]
  );

  /**
   * 重试指定失败任务（卡片级入口，不依赖展开态）：
   * 失败时缓冲已被释放，无法续传失败分片或重试保存，因此这里做一次完整重新下载：
   * 有解析结果 → 复用清单重置进度后重下；解析阶段失败（无清单）→ 走从头解析
   */
  const retryTask = useCallback(
    (taskId: string) => {
      const task = tasksRef.current.find(t => t.id === taskId);
      if (!task || task.state !== "error") {
        return;
      }
      if (!task.playlist?.fragments?.length) {
        restartTask(taskId);
        return;
      }
      // 复用已解析清单：重置分片状态与进度后完整重新下载
      // 失败任务现在会保留缓冲，重新下载前先释放旧的下载器与分片数据，避免两份数据同时占内存
      releaseTaskBuffers(task);
      const segments = task.playlist.fragments.map((f, i) => ({
        index: i,
        state: "pending" as const,
        received: 0,
        total: 0,
        url: f.url,
        retryCount: 0
      }));
      updateTask(task.id, {
        state: "parsed",
        tips: "",
        segments,
        progress: { success: 0, total: 0, percent: 0, buffersize: 0, duration: 0 }
      });
      startTaskDownload(task);
    },
    [restartTask, startTaskDownload, updateTask, releaseTaskBuffers]
  );

  /**
   * 开始指定任务（卡片级入口）：
   * - 已有清单 → 直接按并发调度开始下载
   * - 无清单（刷新恢复/取消后缓冲丢失）→ 重新解析，解析完成后自动开始
   */
  const startTask = useCallback(
    (taskId: string) => {
      const task = tasksRef.current.find(t => t.id === taskId);
      if (!task) { return; }
      // 已在运行/排队中的任务不重复启动
      if (
        task.state === "downloading" ||
        task.state === "merging" ||
        task.state === "queued" ||
        task.state === "paused" ||
        task.state === "parsing"
      ) {
        return;
      }
      if (task.playlist?.fragments?.length) {
        startTaskDownload(task);
      } else {
        restartTask(taskId);
      }
    },
    [startTaskDownload, restartTask]
  );

  /**
   * 对指定任务执行「跳过失败分片合并」：跳过空洞，用已下载完成的 buffer 合并输出
   * @param task 目标任务
   * @param done 合并落盘结束后的回调（批量串行合并用）
   */
  const forceMergeTask = useCallback((task: M3u8Task, done?: () => void) => {
    const rt = task.runtime;
    const down = rt?.down;
    if (!down || !rt.ctx || !down.success) { done?.(); return; }
    // 中断仍在进行中的分片下载
    down.stop();
    // 本次合并跳过的失败分片数
    const skipped = Math.max(0, down.total - down.success);
    updateTask(task.id, { state: "merging" });
    broadcastProgress({
      type: "merging",
      requestId: rt.ctx.requestId,
      success: down.success,
      totalCount: down.total
    });
    // mergeTs 内部已过滤 buffer 空洞（失败分片）；autoClose 交给任务列表统一判断，避免误关整页
    // 以落盘终态为准标记完成/失败，避免"保存失败也显示成功"；结束后释放并发槽并补齐队列
    mergeTs(down, rt.ctx, { ...task.options, autoClose: false }, undefined, (ok, error) => {
      if (ok) {
        updateTask(task.id, {
          state: "complete",
          tips: `已跳过 ${skipped} 个失败分片，下载完成`
        });
        if (task.requestId) {
          broadcastProgress({ type: "complete", requestId: task.requestId });
        }
        maybeAutoClose(task.id);
      } else {
        updateTask(task.id, {
          state: "error",
          tips: `${i18n.saveFailed || "保存失败"}：${error || "unknown"}`
        });
        releaseTaskBuffers(task);
      }
      dispatchRef.current?.();
      done?.();
    });
  }, [updateTask, maybeAutoClose, releaseTaskBuffers]);

  /** 强制合并当前任务：跳过失败分片，用已下载完成的 buffer 合并输出 */
  const forceMerge = useCallback(() => {
    const task = getActiveTask();
    if (!task) { return; }
    forceMergeTask(task);
  }, [getActiveTask, forceMergeTask]);

  /** 批量：依次「跳过失败并合并」所有保留缓冲的失败任务（串行，避免同时生成多个大 Blob） */
  const forceMergeAllFailed = useCallback(() => {
    const list = tasksRef.current.filter(
      t => t.state === "error" && !!t.runtime.down && bufferBytes(t) > 0
    );
    if (!list.length) { return; }
    const run = (i: number) => {
      if (i >= list.length) { return; }
      forceMergeTask(list[i], () => run(i + 1));
    };
    run(0);
  }, [forceMergeTask]);

  /** 批量：重试全部失败任务（按并发上限自动排队） */
  const retryAllFailed = useCallback(() => {
    const ids = tasksRef.current.filter(t => t.state === "error").map(t => t.id);
    if (!ids.length) { return; }
    for (const id of ids) { retryTask(id); }
  }, [retryTask]);

  /**
   * 批量：开始全部「等待下载」任务（idle 与已解析未开始的 parsed）
   * 有解析结果的直接开始下载，刷新恢复等无清单的任务重新解析后自动下载
   */
  const startAllIdle = useCallback(() => {
    const list = tasksRef.current.filter(t => t.state === "idle" || t.state === "parsed");
    if (!list.length) { return; }
    for (const t of list) {
      if (t.playlist?.fragments?.length) {
        startTaskDownload(t);
      } else {
        restartTask(t.id);
      }
    }
  }, [restartTask, startTaskDownload]);

  /** 批量：取消全部排队中的任务（回到「等待下载」，不占用并发槽） */
  const cancelQueuedTasks = useCallback(() => {
    const list = tasksRef.current.filter(t => t.state === "queued");
    if (!list.length) { return; }
    for (const t of list) {
      updateTask(t.id, { state: "idle", tips: "" });
      // 侧边栏资源行按钮从「等待下载」恢复为下载图标
      if (t.requestId) { broadcastProgress({ type: "stopped", requestId: t.requestId }); }
    }
  }, [updateTask]);

  /** 批量：取消全部下载中/已暂停的任务（释放缓冲，回到「等待下载」，并补位队列） */
  const cancelActiveTasks = useCallback(() => {
    const list = tasksRef.current.filter(
      t => t.state === "downloading" || t.state === "paused"
    );
    if (!list.length) { return; }
    for (const t of list) {
      releaseTaskBuffers(t);
      updateTask(t.id, { state: "idle", tips: "已取消下载，缓冲已释放，可重新开始" });
      if (t.requestId) { broadcastProgress({ type: "stopped", requestId: t.requestId }); }
    }
    // 取消释放了并发额度：启动排队中的下一个任务
    setTimeout(() => dispatchRef.current?.(), 0);
  }, [releaseTaskBuffers, updateTask]);

  /** 单条取消：排队中→直接回到等待下载；下载中/已暂停→释放缓冲后回到等待下载 */
  const cancelTask = useCallback((taskId: string) => {
    const t = tasksRef.current.find(x => x.id === taskId);
    if (!t) { return; }
    if (t.state === "queued") {
      updateTask(t.id, { state: "idle", tips: "" });
      if (t.requestId) { broadcastProgress({ type: "stopped", requestId: t.requestId }); }
      return;
    }
    if (t.state === "downloading" || t.state === "paused") {
      releaseTaskBuffers(t);
      updateTask(t.id, { state: "idle", tips: "已取消下载，缓冲已释放，可重新开始" });
      if (t.requestId) { broadcastProgress({ type: "stopped", requestId: t.requestId }); }
      // 取消释放了并发额度：启动排队中的下一个任务
      setTimeout(() => dispatchRef.current?.(), 0);
    }
  }, [releaseTaskBuffers, updateTask]);

  /** 批量：暂停全部下载中的任务（保留已下载缓冲，可继续/取消） */
  const pauseAllActive = useCallback(() => {
    const list = tasksRef.current.filter(t => t.state === "downloading" && t.runtime.down);
    if (!list.length) { return; }
    for (const t of list) {
      try { t.runtime.down?.pause(); } catch { /* ignore */ }
      updateTask(t.id, { state: "paused" });
      if (t.requestId) { broadcastProgress({ type: "paused", requestId: t.requestId }); }
    }
  }, [updateTask]);

  /** 批量：清理全部「下载完成」任务记录（只删记录，不影响已保存的文件） */
  const clearCompletedTasks = useCallback(() => {
    const ids = tasksRef.current.filter(t => t.state === "complete").map(t => t.id);
    if (!ids.length) { return; }
    // skipSync=true：已完成任务的侧边栏记录早已按待办语义移除，无需再回删
    for (const id of ids) { closeTask(id, true); }
  }, [closeTask]);

  /** 设置当前任务的密钥信息 */
  const setKeyInfo = useCallback(
    (info: any) => {
      const task = getActiveTask();
      if (task) {
        updateTask(task.id, { keyInfo: info });
      }
    },
    [getActiveTask, updateTask]
  );

  /** 为当前任务添加可能的密钥 */
  const addPossibleKey = useCallback(
    (key: string) => {
      const task = getActiveTask();
      if (task) {
        updateTask(task.id, t => ({
          possibleKeys: t.possibleKeys.some(k => k === key)
            ? t.possibleKeys
            : [...t.possibleKeys, key]
        }));
      }
    },
    [getActiveTask, updateTask]
  );

  /**
   * 页面关闭前：有未完成的任务时弹原生"确认离开"（浏览器只显示通用文案）；
   * 真正卸载（pagehide）时才停止任务/关流/移除请求头规则——用户取消关闭时任务必须继续
   */
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      // 解析/排队/下载/暂停/合并 都视为"内容没有下载完"
      const unfinished = tasksRef.current.some(t =>
        t.state === "parsing" || t.state === "queued" ||
        t.state === "downloading" || t.state === "paused" || t.state === "merging"
      );
      if (!unfinished) { return; }
      e.preventDefault();
      e.returnValue = "";
    };
    const onPageHide = () => {
      // 立即写回：确保删除/新增/状态变更在刷新或关闭页面后依然生效（副实例不写）
      if (isPrimary) {
        persistTasks(tasksRef.current);
      }
      for (const task of tasksRef.current) {
        task.runtime.down?.stop();
        if (task.runtime.fileStream) {
          try {
            task.runtime.fileStream.close();
          } catch {
            /* ignore */
          }
          task.runtime.fileStream = undefined;
        }
        removeTaskHeadersRule(task);
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [persistTasks, removeTaskHeadersRule, isPrimary]);

  /** 当前查看的任务 */
  const activeTask = useMemo(
    () => tasks.find(t => t.id === activeTaskId) ?? null,
    [tasks, activeTaskId]
  );

  const value: StoreValue = {
    ready,
    secondary,
    takeOverPrimary,
    focusPrimaryPage,
    tasks,
    activeTaskId,
    setActiveTaskId,
    addTask,
    syncTasks,
    closeTask,
    playlist: activeTask?.playlist ?? null,
    sourceUrl: activeTask?.url ?? "",
    sourcePageUrl: activeTask?.sourcePageUrl ?? "",
    segments: activeTask?.segments ?? [],
    progress:
      activeTask?.progress ?? {
        success: 0,
        total: 0,
        percent: 0,
        buffersize: 0,
        duration: 0
      },
    downloadState: activeTask?.state ?? "idle",
    options: activeTask?.options ?? defaultDownloadOptions,
    tips: activeTask?.tips ?? "",
    keyInfo: activeTask?.keyInfo ?? null,
    possibleKeys: activeTask?.possibleKeys ?? [],
    updateOptions,
    parseUrl,
    parseText,
    startDownload,
    stopDownload,
    togglePauseTask,
    stopAllDownload,
    closeAllTasks,
    retrySegment,
    retryAllErrors,
    retryTask,
    startTask,
    restartTask,
    forceMerge,
    maxParallelTasks,
    setMaxParallelTasks: updateMaxParallelTasks,
    threadCount,
    setThreadCount: updateThreadCount,
    retryAllFailed,
    forceMergeAllFailed,
    startAllIdle,
    cancelQueuedTasks,
    cancelActiveTasks,
    cancelTask,
    pauseAllActive,
    clearCompletedTasks,
    buffersAvailable: !!(activeTask?.runtime.down && activeTask.runtime.ctx),
    displayFileName: activeTask ? computeFileName(activeTask) : "",
    setKeyInfo,
    addPossibleKey
  };

  return (
    <StoreContext.Provider value={value}>
      {props.children}
    </StoreContext.Provider>
  );
}

/** 获取 m3u8 store */
export function useM3u8Store(): StoreValue {
  const ctx = useContext(StoreContext);
  if (!ctx) {
    throw new Error("useM3u8Store 必须在 M3u8StoreProvider 内使用");
  }
  return ctx;
}
