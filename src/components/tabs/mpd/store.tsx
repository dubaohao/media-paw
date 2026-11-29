// @ts-nocheck
/**
 * MPD 下载页全局 store（多任务版）
 * 迁移自 js/mpd.js 的 mpdJson/showSegment/getInfo 及相关逻辑，并参考 m3u8 下载页的
 * 多任务架构改造为 React Context 集中管理：
 * - 页面内可同时承载多个下载任务（tasks 数组），每个任务独立解析/下载/合并
 * - 组件默认读取 activeTask（当前查看的任务），对外仍暴露原有的 flat 字段作为派生视图
 * - popup 通过 mpdAddTask 消息向本页面追加任务（复用同一页面，不再新开标签）
 * - 任务级并发上限 2，超出自动排队（queued），终态/停止/关闭后按 FIFO 补位
 * - 会话锁保证同一时间只有一个页面实例恢复/保存任务记录，避免多开互相覆盖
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
import {
  parseMpdUrl,
  getSegmentText,
  getInitUri,
  toM3U8,
  downloadTrack,
  mergeTracks,
  buildFileName,
  saveBlob,
  countInfo,
  type MpdTrack,
  type DrmInfo,
  type TrackType
} from "~lib/mpd-core";

/** 任务状态（idle=未解析/已停止，ready=已解析待下载，queued=排队中） */
export type MpdTaskState =
  | "idle"
  | "parsing"
  | "ready"
  | "queued"
  | "downloading"
  | "merging"
  | "complete"
  | "error";

/** 任务级并发上限：同时下载的任务数，超出自动排队（终态后依次启动 queued 任务） */
const MAX_PARALLEL_TASKS = 2;

/** 持久化任务记录条数上限（只保留最新），避免 storage.local 配额写满导致保存静默失效 */
const TASK_RECORD_LIMIT = 200;

/** 任务记录的持久化存储键 */
const TASK_STORE_KEY = "mpdTaskRecords";

/** 多开保护：主实例锁的 storage key（只有主实例恢复/保存任务记录） */
const PAGE_OWNER_KEY = "mpdPageOwner";
/** 主实例心跳间隔 */
const PAGE_OWNER_HEARTBEAT_MS = 4000;
/** 超过该时长未心跳视为主实例已失效（浏览器崩溃/强关标签页） */
const PAGE_OWNER_STALE_MS = 12000;

/** 请求头 DNR 规则 id 基数（避免与其他页面/模块的规则 id 冲突） */
const DNR_BASE = 300000;

/** 未完成任务恢复时的提示文案 */
const RESTORE_UNFINISHED_TIP = "页面刷新前该任务未完成，需重新解析后下载";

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

/** 任务运行时资源（可变引用，不触发渲染，不持久化） */
interface MpdTaskRuntime {
  /** 停止标志：下载循环中检测后退出 */
  stopFlag: boolean;
  /** 解析完成后是否自动开始下载（「解析并下载」/从头重试使用） */
  autoDown: boolean;
  /** 该任务的请求头 DNR 会话规则 id */
  headersRuleId?: number;
  /** 下载中断控制器：停止/关闭/重试时 abort，可立即中断进行中的分片 fetch */
  controller?: AbortController;
}

/** 单个下载任务 */
export interface MpdTask {
  /** 任务唯一 id */
  id: string;
  /** 任务创建时间（时间戳，用于卡片展示与先后顺序） */
  createdAt: number;
  /** MPD 地址 */
  url: string;
  /** 来源网页地址（留档：便于日后回到原网页重新抓取） */
  tabUrl: string;
  /** 视频标题 */
  title: string;
  /** 嗅探 requestId（侧边栏进度对应） */
  requestId: string;
  /** 嗅探到的请求头 */
  requestHeaders: any;
  /** 任务状态 */
  state: MpdTaskState;
  /** 解析后的 manifest（mpd-parser 输出，恢复的任务为 null） */
  manifest: any;
  /** 全部轨道 */
  tracks: MpdTrack[];
  /** DRM 信息 */
  drm: DrmInfo[];
  /** 总时长（秒） */
  duration: number;
  /** 当前预览分片的轨道类型 */
  previewType: TrackType;
  /** 当前预览分片的轨道 id */
  previewId: string;
  /** 分片 URL 文本 */
  segmentText: string;
  /** init 分片 URL */
  initUri: string | undefined;
  /** 轨道数量信息文本 */
  countText: string;
  /** 整体下载进度 0-100 */
  progress: number;
  /** 提示信息（失败原因/恢复提示等） */
  tips: string;
  /** 选中下载的轨道 id 列表 */
  selectedIds: string[];
  /** 运行时资源 */
  runtime: MpdTaskRuntime;
}

/** 任务记录的持久化结构：只存元数据，不含 manifest/tracks 等大字段 */
interface PersistedTask {
  id?: string;
  createdAt?: number;
  url: string;
  tabUrl?: string;
  title?: string;
  requestId?: string;
  requestHeaders?: any;
  state?: MpdTaskState;
  selectedIds?: string[];
  progress?: number;
  tips?: string;
}

/** 新任务参数（URL 参数与 mpdAddTask 消息共用） */
export interface MpdTaskParams {
  url?: string;
  tabUrl?: string | null;
  title?: string | null;
  requestHeaders?: any;
  requestId?: string | null;
  tabId?: number;
  /** 解析完成后是否自动开始下载（侧边栏「下载」入口按全局设置传入） */
  autoDown?: boolean;
}

/** store 对外暴露的值 */
interface StoreValue {
  /** G 初始化完成且主实例选举完成（副实例也视为 ready，由 secondary 分支渲染） */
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
  /** 任务列表 */
  tasks: MpdTask[];
  /** 当前查看的任务 id */
  activeTaskId: string | null;
  setActiveTaskId: (id: string | null) => void;
  /** 追加任务并自动解析（mpdAddTask 消息入口），返回任务 id */
  addTask: (params: MpdTaskParams) => Promise<string>;
  /** 关闭并移除任务（下载中先停止，同时移除请求头规则） */
  closeTask: (id: string) => void;
  /** 重试指定任务：无解析结果时从头解析并下载，已解析则复用清单重新下载 */
  retryTask: (id: string) => void;
  /** 从头重试指定任务：清空解析结果与进度后重新解析并自动开始下载 */
  restartTask: (id: string) => void;
  /** 停止所有进行中的任务（下载中/合并中/排队中） */
  stopAllDownload: () => void;
  /** 清空：停止并关闭全部任务 */
  closeAllTasks: () => void;

  // —— 以下均为 activeTask 派生视图（无任务时为空默认值）——
  /** 是否正在解析当前任务 */
  parsing: boolean;
  /** 当前任务的 MPD URL */
  mpdUrl: string;
  /** 当前任务的标题 */
  title: string;
  /** 当前任务的 requestId */
  requestId: string;
  /** 当前任务的 manifest */
  manifest: any;
  /** 当前任务的全部轨道 */
  tracks: MpdTrack[];
  /** 当前任务的 DRM 信息 */
  drm: DrmInfo[];
  /** 当前任务总时长 */
  duration: number;
  /** 当前预览分片的轨道类型 */
  previewType: TrackType;
  /** 当前预览分片的轨道 id */
  previewId: string;
  /** 分片 URL 文本 */
  segmentText: string;
  /** init 分片 URL */
  initUri: string | undefined;
  /** 轨道数量信息文本 */
  countText: string;
  /** 当前任务下载状态 */
  downloadState: MpdTaskState;
  /** 当前任务整体下载进度 0-100 */
  downloadProgress: number;
  /** 当前任务错误信息 */
  error: string;
  /** 新增任务并解析（保留原有签名，等价于 addTask） */
  parseUrl: (url: string) => Promise<void>;
  /** 切换当前任务中某轨道的选中态 */
  toggleTrack: (id: string) => void;
  /** 切换当前任务的预览轨道 */
  selectPreview: (type: TrackType, id: string) => void;
  /** 开始下载当前任务已选中的轨道 */
  startDownload: () => Promise<void>;
  /** 停止当前任务下载 */
  stopDownload: () => void;
  /** 转换当前预览轨道为 m3u8 并打开 m3u8.html */
  convertToM3U8: () => void;
}

const StoreContext = createContext<StoreValue | null>(null);

/**
 * 安全解析 URL 中的 requestHeaders（JSON 字符串）
 * @param raw 原始字符串
 * @returns 解析后的对象，解析失败时返回空对象
 */
function parseHeaders(raw: string | null | undefined): any {
  if (!raw) { return {}; }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** MPD Store Provider：封装多任务解析/下载/状态管理 */
export function MpdStoreProvider(props: { children: React.ReactNode }) {
  /** G 初始化完成标记 */
  const [gReady, setGReady] = useState(false);
  /** 任务列表 */
  const [tasks, setTasks] = useState<MpdTask[]>([]);
  /** 当前查看的任务 id */
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);

  // —— refs：供事件回调/消息监听读取最新值 ——
  const tasksRef = useRef<MpdTask[]>([]);
  tasksRef.current = tasks;
  const activeTaskIdRef = useRef<string | null>(null);
  activeTaskIdRef.current = activeTaskId;
  /** 任务调度器引用：下载终态钩子通过它触发排队补位（避免 useCallback 循环依赖） */
  const dispatchRef = useRef<(() => void) | null>(null);
  /** 任务 id / DNR 规则 id 计数器 */
  const taskSeq = useRef(0);
  const dnrSeq = useRef(0);
  /** 本扩展页面自身的 tabId（DNR 规则条件用） */
  const pageTabIdRef = useRef<number | null>(null);
  /** 首次「从 storage 恢复任务」是否已完成（完成前不回写，避免空列表覆盖历史记录） */
  const restoredRef = useRef(false);
  /** 持久化写回防抖定时器 */
  const persistTimerRef = useRef<number | null>(null);

  // —— 多开保护 ——
  /** 本页是否为主实例（确认前不恢复、不保存） */
  const [isPrimary, setIsPrimary] = useState(false);
  /** 非 null：本页为副实例 */
  const [secondary, setSecondary] = useState<StoreValue["secondary"]>(null);
  /** 本页实例 id */
  const pageInstanceIdRef = useRef("");
  /** 主实例心跳定时器 */
  const ownerHeartbeatRef = useRef<number | null>(null);
  /** 本页是否持有主实例锁 */
  const ownerClaimedRef = useRef(false);

  /** 等待 G 初始化完成 */
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (G.initSyncComplete && G.initLocalComplete) {
        clearInterval(timer);
        setGReady(true);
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
   * - 主实例被接管后停止心跳/停止持久化并中止本页下载
   */
  useEffect(() => {
    let cancelled = false;
    const area = pageOwnerArea();
    const instanceId = `mpd${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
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
          // 同一个标签页：说明是刷新前旧实例留下的锁，直接接管，不弹「已有下载页」提示
          const sameTab = owner?.tabId != null && tabId != null && owner.tabId === tabId;
          const alive =
            !!owner &&
            owner.instanceId !== instanceId &&
            !sameTab &&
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

    /** 主实例锁变更：被其他页面接管时停止写记录、中止本页下载并提示 */
    const onChanged = (changes: any) => {
      if (!(PAGE_OWNER_KEY in changes) || !ownerClaimedRef.current) { return; }
      const next = changes[PAGE_OWNER_KEY].newValue as PageOwnerInfo | undefined;
      if (next && next.instanceId !== pageInstanceIdRef.current) {
        stopHeartbeat();
        ownerClaimedRef.current = false;
        setIsPrimary(false);
        setSecondary({ tabId: next.tabId ?? null, takenOver: true });
        // 旧主实例已被接管：中止本页下载，避免两个页面重复下载同一任务
        for (const task of tasksRef.current) {
          task.runtime.stopFlag = true;
          const controller = task.runtime.controller;
          task.runtime.controller = undefined;
          try { controller?.abort(); } catch { /* ignore */ }
        }
        setTasks(prev =>
          prev.map(t =>
            t.state === "downloading" || t.state === "merging" || t.state === "queued"
              ? { ...t, state: "idle", tips: "任务管理已切换到另一个下载页" }
              : t
          )
        );
      }
    };
    chrome.storage.onChanged.addListener(onChanged);

    /** 刷新/关闭页面时同步释放主实例锁（React 卸载不一定执行），避免下次打开误判有活跃页面 */
    const releaseOwner = () => {
      if (!ownerClaimedRef.current) { return; }
      ownerClaimedRef.current = false;
      try { area.remove(PAGE_OWNER_KEY); } catch { /* ignore */ }
    };
    window.addEventListener("pagehide", releaseOwner);

    return () => {
      cancelled = true;
      window.removeEventListener("pagehide", releaseOwner);
      chrome.storage.onChanged.removeListener(onChanged);
      stopHeartbeat();
      // 页面关闭时释放主实例锁，其他页面可立即接管
      releaseOwner();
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

  /**
   * 创建空任务对象（含独立运行时资源）
   * @param params 任务参数（可带已被恢复的 id/createdAt/selectedIds/progress）
   * @returns 新任务对象
   */
  const createTask = useCallback((params: MpdTaskParams & {
    id?: string;
    createdAt?: number;
    selectedIds?: string[];
    progress?: number;
  }): MpdTask => {
    taskSeq.current += 1;
    return {
      id: params.id || `mpd${Date.now()}_${taskSeq.current}`,
      createdAt: typeof params.createdAt === "number" ? params.createdAt : Date.now(),
      url: params.url || "",
      tabUrl: params.tabUrl || "",
      title: params.title || "",
      requestId: params.requestId || "",
      requestHeaders: params.requestHeaders ?? {},
      state: "idle",
      manifest: null,
      tracks: [],
      drm: [],
      duration: 0,
      previewType: "video",
      previewId: "",
      segmentText: "",
      initUri: undefined,
      countText: "",
      progress: typeof params.progress === "number" ? params.progress : 0,
      tips: "",
      selectedIds: Array.isArray(params.selectedIds) ? params.selectedIds : [],
      runtime: { stopFlag: false, autoDown: !!params.autoDown }
    };
  }, []);

  /**
   * 从 storage.local 恢复任务记录：
   * 只恢复元数据与状态，不恢复 manifest/tracks；complete/error 原样恢复，
   * 其余未完成任务统一降级为 idle 并提示需重新解析，恢复后不自动开始下载
   */
  const restoreTasks = useCallback(async (): Promise<MpdTask[]> => {
    let records: PersistedTask[] = [];
    try {
      const res = await chrome.storage.local.get(TASK_STORE_KEY);
      const list = res?.[TASK_STORE_KEY];
      if (Array.isArray(list)) { records = list; }
    } catch {
      return [];
    }
    const result: MpdTask[] = [];
    for (const r of records) {
      if (!r || !r.url) { continue; }
      const task = createTask({
        id: r.id,
        createdAt: r.createdAt,
        url: r.url,
        tabUrl: r.tabUrl,
        title: r.title,
        requestId: r.requestId,
        requestHeaders: r.requestHeaders,
        selectedIds: r.selectedIds,
        progress: typeof r.progress === "number" ? r.progress : 0
      });
      task.tips = r.tips || "";
      // 仅终态原样恢复；未完成任务的清单已丢失，恢复为 idle（等待重新解析）
      task.state =
        r.state === "complete" ? "complete" : r.state === "error" ? "error" : "idle";
      if (task.state === "idle") {
        task.tips = RESTORE_UNFINISHED_TIP;
      }
      result.push(task);
    }
    return result;
  }, [createTask]);

  /** 把任务列表写回 storage.local（只写可序列化的元数据） */
  const persistTasks = useCallback((list: MpdTask[]) => {
    const records: PersistedTask[] = list.map(t => ({
      id: t.id,
      createdAt: t.createdAt,
      url: t.url,
      tabUrl: t.tabUrl,
      title: t.title,
      requestId: t.requestId,
      requestHeaders: t.requestHeaders,
      state: t.state,
      selectedIds: t.selectedIds,
      progress: t.progress,
      tips: t.tips
    }));
    try {
      // 只保留最新的 N 条记录：列表按加入顺序排列，slice(-N) 即保留最新
      const capped = records.slice(-TASK_RECORD_LIMIT);
      chrome.storage.local.set({ [TASK_STORE_KEY]: capped }, () => {
        const err = chrome.runtime.lastError;
        if (err) {
          console.warn("[猫爪] MPD 下载任务记录保存失败：", err.message);
        }
      });
    } catch {
      /* storage 不可用时忽略 */
    }
  }, []);

  /** 任务状态 → 嗅探记录下载状态映射（回写 background/侧边栏） */
  const TASK_TO_MEDIA_STATE: Record<string, string> = {
    downloading: "downloading",
    merging: "merging",
    queued: "queued",
    idle: "idle",
    complete: "done",
    error: "error"
  };

  /** 回写任务状态到嗅探记录（background 按 requestId 定位，驱动侧边栏待办队列） */
  const reportTaskState = useCallback((task: MpdTask, state: string) => {
    const mapped = TASK_TO_MEDIA_STATE[state];
    if (!mapped || !task.requestId) { return; }
    try {
      chrome.runtime.sendMessage({
        Message: "mediaStateChange",
        requestId: task.requestId,
        state: mapped
      });
    } catch {
      /* SW 未就绪时忽略 */
    }
  }, []);

  /** 更新任务（不可变）；状态变化时自动回写嗅探记录 */
  const updateTask = useCallback(
    (
      id: string,
      patch: Partial<MpdTask> | ((t: MpdTask) => Partial<MpdTask>)
    ) => {
      setTasks(prev =>
        prev.map(t => {
          if (t.id !== id) { return t; }
          const p = typeof patch === "function" ? patch(t) : patch;
          if (p.state && p.state !== t.state) {
            reportTaskState(t, p.state);
          }
          return { ...t, ...p };
        })
      );
    },
    [reportTaskState]
  );

  /**
   * 为任务安装请求头会话规则（Referer/Cookie 属 forbidden header，fetch 无法直接设置）
   * 多任务并发时后安装的规则优先，与 m3u8 下载页的处理保持一致
   */
  const addTaskHeadersRule = useCallback(
    (task: MpdTask, callback: () => void) => {
      const data = task.requestHeaders ?? {};
      if (!Object.keys(data).length) {
        callback();
        return;
      }
      // 同一任务重复安装规则（重新解析/重试）时先移除旧规则，避免会话规则无限叠加泄漏
      const staleRuleId = task.runtime.headersRuleId;
      dnrSeq.current += 1;
      const ruleId = DNR_BASE + dnrSeq.current;
      task.runtime.headersRuleId = ruleId;
      const condition: any = {
        resourceTypes: ["xmlhttprequest", "media", "image"]
      };
      if (pageTabIdRef.current != null) {
        condition.tabIds = [pageTabIdRef.current];
      } else {
        // 无 tab（sidepanel 场景）：限定扩展自身发起的请求
        if (G.version < 101 || (G.isFirefox && G.version < 113)) {
          callback();
          return;
        }
        condition.initiatorDomains = [new URL(chrome.runtime.getURL("")).hostname];
      }
      chrome.declarativeNetRequest.updateSessionRules(
        {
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
                  value: String(data[key])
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
  const removeTaskHeadersRule = useCallback((task: MpdTask) => {
    if (task.runtime.headersRuleId == null) { return; }
    chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [task.runtime.headersRuleId]
    });
    task.runtime.headersRuleId = undefined;
  }, []);

  /**
   * 解析指定任务：安装请求头规则 → 拉取并解析 MPD → 写入 manifest/tracks 等字段
   * @param taskOrId 任务对象或任务 id（addTask 新建任务时传对象，避免 tasksRef 尚未刷新）
   */
  const parseTask = useCallback(
    async (taskOrId: MpdTask | string) => {
      const task =
        typeof taskOrId === "string"
          ? tasksRef.current.find(t => t.id === taskOrId)
          : taskOrId;
      if (!task) { return; }
      if (!task.url) {
        updateTask(task.id, { state: "error", tips: "缺少 MPD 地址，无法解析" });
        return;
      }
      task.runtime.stopFlag = false;
      updateTask(task.id, { state: "parsing", tips: "" });
      await new Promise<void>(resolve => addTaskHeadersRule(task, resolve));
      try {
        const result = await parseMpdUrl(task.url);
        const all = [
          ...result.videoTracks,
          ...result.audioTracks,
          ...result.textTracks
        ];
        // 恢复/重解析的任务沿用用户此前的选择；首次解析保留 parseMpdContent 的默认选中
        const preferred = new Set(task.selectedIds);
        if (preferred.size && all.some(t => preferred.has(t.id))) {
          all.forEach(t => { t.selected = preferred.has(t.id); });
        }
        const first =
          all.find(t => t.selected) || all[0] || null;
        updateTask(task.id, {
          manifest: result.manifest,
          tracks: all,
          drm: result.drm,
          duration: result.duration,
          previewType: first ? first.type : "video",
          previewId: first ? first.id : "",
          segmentText: first
            ? getSegmentText(result.manifest, first.type, first.id)
            : "",
          initUri: first
            ? getInitUri(result.manifest, first.type, first.id)
            : undefined,
          countText: first
            ? countInfo(first.segmentCount, result.duration)
            : "",
          selectedIds: all.filter(t => t.selected).map(t => t.id),
          state: "ready",
          tips: ""
        });
      } catch (e: any) {
        updateTask(task.id, {
          state: "error",
          tips: e?.message || String(e)
        });
      }
    },
    [addTaskHeadersRule, updateTask]
  );

  /**
   * 开始下载指定任务：并发额度未满时逐轨顺序下载并合并保存，否则转入排队
   * @param taskId 任务 id
   * @param fromQueue true=由调度器启动（不再判断插队）
   */
  const startTaskDownload = useCallback(
    async (taskId: string, fromQueue = false) => {
      const task = tasksRef.current.find(t => t.id === taskId);
      if (!task || !task.manifest) { return; }
      const selected = task.tracks.filter(t => task.selectedIds.includes(t.id));
      if (!selected.length) {
        updateTask(task.id, { state: "error", tips: i18n.noSelected || "未选择轨道" });
        return;
      }
      // 任务级排队：进行中（下载中/合并中）任务达到并发上限时转入排队
      const running = tasksRef.current.filter(
        t => t.state === "downloading" || t.state === "merging"
      ).length;
      // 队列里已有更早加入的任务：即使还有空位也不插队，交给调度器按顺序补位
      const olderWaiting = !fromQueue && tasksRef.current.some(
        t => t.id !== task.id && t.state === "queued"
      );
      if (running >= MAX_PARALLEL_TASKS || olderWaiting) {
        updateTask(task.id, { state: "queued", tips: "" });
        if (running < MAX_PARALLEL_TASKS) {
          dispatchRef.current?.();
        }
        return;
      }

      task.runtime.stopFlag = false;
      // 新建中断控制器：停止时 abort 可立即中断进行中的分片请求
      const controller = new AbortController();
      task.runtime.controller = controller;
      // 重置选中轨道的进度，保证重试时进度条从 0 开始
      const resetTracks = task.tracks.map(t =>
        task.selectedIds.includes(t.id)
          ? { ...t, progress: 0, state: "idle" as const }
          : t
      );
      updateTask(task.id, { state: "downloading", progress: 0, tips: "", tracks: resetTracks });
      await new Promise<void>(resolve => addTaskHeadersRule(task, resolve));

      const blobs: Blob[] = [];
      try {
        for (let i = 0; i < selected.length; i++) {
          // 停止标志：每轨下载完成后检测，命中即保留进度回到 idle
          if (task.runtime.stopFlag) {
            updateTask(task.id, {
              state: "idle",
              tips: "已停止，可重新下载"
            });
            return;
          }
          const track = selected[i];
          updateTask(task.id, t => ({
            tracks: t.tracks.map(x =>
              x.id === track.id ? { ...x, state: "downloading" as const } : x
            )
          }));
          const blob = await downloadTrack(
            task.manifest,
            track,
            percent => {
              const overall = Math.min(
                100,
                Math.floor(((i + percent / 100) / selected.length) * 100)
              );
              updateTask(task.id, t => ({
                progress: overall,
                tracks: t.tracks.map(x =>
                  x.id === track.id
                    ? { ...x, progress: percent, state: "downloading" as const }
                    : x
                )
              }));
            },
            task.requestId || undefined,
            controller.signal
          );
          blobs.push(blob);
          updateTask(task.id, t => ({
            progress: Math.floor(((i + 1) / selected.length) * 100),
            tracks: t.tracks.map(x =>
              x.id === track.id
                ? { ...x, progress: 100, state: "complete" as const }
                : x
            )
          }));
        }

        // 合并阶段前再检测一次停止（避免用户停止后又触发保存）
        if (task.runtime.stopFlag) {
          updateTask(task.id, { state: "idle", tips: "已停止，可重新下载" });
          return;
        }
        updateTask(task.id, { state: "merging", progress: 100 });
        // 合并轨道（简单字节拼接，复杂 mux 留待后续版本）
        const merged = mergeTracks(blobs);
        const fileName = buildFileName(selected[0], task.url, task.title);
        saveBlob(merged, fileName);
        updateTask(task.id, { state: "complete", progress: 100, tips: "" });
      } catch (e: any) {
        // 只有仍持有本次控制器时才回写状态：
        // 停止/关闭/重试已先行清空控制器并自行处理状态，避免 catch 覆盖新状态
        if (task.runtime.controller === controller) {
          if (e?.name === "AbortError" || task.runtime.stopFlag) {
            // 主动停止（abort / stopFlag）不算失败：回到 idle，可重新下载
            updateTask(task.id, {
              state: "idle",
              tips: "已停止，可重新下载"
            });
          } else {
            updateTask(task.id, {
              state: "error",
              tips: e?.message || String(e)
            });
          }
        }
      } finally {
        // 合并用的 blob 只在本函数内持有，结束后立即释放引用
        blobs.length = 0;
        if (task.runtime.controller === controller) {
          task.runtime.controller = undefined;
        }
        // 释放并发额度：启动排队中的下一个任务
        setTimeout(() => dispatchRef.current?.(), 0);
      }
    },
    [addTaskHeadersRule, updateTask]
  );

  /** 任务调度：并发额度未满时按任务加入顺序（FIFO）启动排队中的任务 */
  const dispatchQueuedTasks = () => {
    const list = tasksRef.current;
    const running = list.filter(
      t => t.state === "downloading" || t.state === "merging"
    ).length;
    if (running >= MAX_PARALLEL_TASKS) { return; }
    // find 取第一个匹配项：任务数组按加入顺序追加，天然是先加入先执行
    const next = list.find(t => t.state === "queued");
    if (next) { startTaskDownload(next.id, true); }
  };
  dispatchRef.current = dispatchQueuedTasks;

  /** 每任务 autoDown：解析完成（ready）且带自动下载标记时启动下载 */
  useEffect(() => {
    for (const task of tasks) {
      if (task.runtime.autoDown && task.state === "ready" && task.manifest) {
        task.runtime.autoDown = false;
        startTaskDownload(task.id);
      }
    }
  }, [tasks, startTaskDownload]);

  /** 停止指定任务：置位停止标志，下载循环中检测后回到 idle（进度保留） */
  const stopTask = useCallback(
    (id: string) => {
      const task = tasksRef.current.find(t => t.id === id);
      if (!task) { return; }
      task.runtime.stopFlag = true;
      // 立即中断进行中的分片 fetch（controller 先摘除，旧循环的 catch 不再回写状态）
      const controller = task.runtime.controller;
      task.runtime.controller = undefined;
      try { controller?.abort(); } catch { /* ignore */ }
      // 排队中的任务没有下载循环，直接取消并补位；
      // 下载中/合并中只置停止标志，等循环真正退出（finally 中派发）再释放并发额度
      if (task.state === "queued") {
        updateTask(task.id, { state: "idle", tips: "已停止，可重新下载" });
        setTimeout(() => dispatchRef.current?.(), 0);
      } else if (task.state === "downloading" || task.state === "merging") {
        updateTask(task.id, {
          state: "idle",
          tips: "已停止，可重新下载"
        });
      }
    },
    [updateTask]
  );

  /** 关闭并移除任务（下载中先停止，同时移除其请求头规则） */
  const closeTask = useCallback(
    (id: string) => {
      const task = tasksRef.current.find(t => t.id === id);
      if (task) {
        task.runtime.stopFlag = true;
        // 立即中断进行中的下载，避免关闭后仍在后台拉分片
        const controller = task.runtime.controller;
        task.runtime.controller = undefined;
        try { controller?.abort(); } catch { /* ignore */ }
        removeTaskHeadersRule(task);
      }
      // 函数式 updater：一次关闭多个任务时基于最新列表过滤，互不覆盖
      setTasks(prev => prev.filter(t => t.id !== id));
      if (activeTaskIdRef.current === id) {
        setActiveTaskId(null);
      }
    },
    [removeTaskHeadersRule]
  );

  /** 停止所有进行中的任务（下载中/合并中/排队中）：列表视图「全部停止」入口 */
  const stopAllDownload = useCallback(() => {
    for (const task of tasksRef.current) {
      if (
        task.state !== "downloading" &&
        task.state !== "merging" &&
        task.state !== "queued"
      ) {
        continue;
      }
      task.runtime.stopFlag = true;
      // 立即中断该任务进行中的分片请求
      const controller = task.runtime.controller;
      task.runtime.controller = undefined;
      try { controller?.abort(); } catch { /* ignore */ }
      updateTask(task.id, { state: "idle", tips: "已停止，可重新下载" });
    }
    setTimeout(() => dispatchRef.current?.(), 0);
  }, [updateTask]);

  /** 清空：停止并关闭全部任务 */
  const closeAllTasks = useCallback(() => {
    for (const task of tasksRef.current) {
      task.runtime.stopFlag = true;
      const controller = task.runtime.controller;
      task.runtime.controller = undefined;
      try { controller?.abort(); } catch { /* ignore */ }
      removeTaskHeadersRule(task);
    }
    setTasks([]);
    setActiveTaskId(null);
  }, [removeTaskHeadersRule]);

  /**
   * 从头重试指定任务：清空解析结果与进度后重新解析并自动开始下载
   * （解析卡死/清单过期/恢复的任务需要重新解析时使用）
   */
  const restartTask = useCallback(
    (id: string) => {
      const task = tasksRef.current.find(t => t.id === id);
      if (!task) { return; }
      task.runtime.stopFlag = true;
      task.runtime.autoDown = true;
      // 立即中断旧下载（摘除控制器，旧循环不再回写状态），再重新解析
      const controller = task.runtime.controller;
      task.runtime.controller = undefined;
      try { controller?.abort(); } catch { /* ignore */ }
      removeTaskHeadersRule(task);
      updateTask(task.id, {
        state: "parsing",
        tips: "",
        manifest: null,
        tracks: [],
        drm: [],
        duration: 0,
        previewType: "video",
        previewId: "",
        segmentText: "",
        initUri: undefined,
        countText: "",
        progress: 0,
        selectedIds: []
      });
      parseTask(task);
    },
    [parseTask, removeTaskHeadersRule, updateTask]
  );

  /**
   * 重试指定任务：
   * 无解析结果（恢复的任务/解析失败）→ 从头解析并下载；
   * 已有解析结果 → 复用清单重置进度后整部重新下载
   */
  const retryTask = useCallback(
    (id: string) => {
      const task = tasksRef.current.find(t => t.id === id);
      if (!task) { return; }
      if (!task.manifest) {
        restartTask(id);
        return;
      }
      task.runtime.stopFlag = false;
      updateTask(task.id, {
        state: "ready",
        tips: "",
        progress: 0,
        tracks: task.tracks.map(t =>
          task.selectedIds.includes(t.id)
            ? { ...t, progress: 0, state: "idle" as const }
            : t
        )
      });
      startTaskDownload(task.id);
    },
    [restartTask, startTaskDownload, updateTask]
  );

  /** 获取当前查看的任务 */
  const getActiveTask = useCallback(
    (): MpdTask | undefined =>
      tasksRef.current.find(t => t.id === activeTaskIdRef.current),
    []
  );

  /** 追加任务并自动解析（mpdAddTask 消息入口），返回任务 id */
  /**
   * 同一轮同步推送的防重表（去重键 → 任务 id）。
   * tasksRef 是渲染快照，同一 tick 连续收到两条相同推送时查不到彼此，靠它兜住。
   */
  const pendingAddsRef = useRef<Map<string, string>>(new Map());

  const addTask = useCallback(
    async (params: MpdTaskParams): Promise<string> => {
      // 去重键：同一嗅探记录（requestId）或同一 MPD 地址
      const dedupeKeys = [
        params?.requestId != null ? `r:${params.requestId}` : "",
        params?.url ? `u:${params.url}` : ""
      ].filter(Boolean);
      // 防重 1：同 requestId（同一嗅探记录）或同 URL 的现存任务 → 忽略推送，直接返回已有任务
      const dup = tasksRef.current.find(t =>
        (params?.requestId &&
          t.requestId &&
          String(t.requestId) === String(params.requestId)) ||
        (params?.url && t.url && t.url === params.url)
      );
      if (dup) { return dup.id; }
      // 防重 2：本轮刚加入、状态还没回流到 tasksRef 的任务
      for (const key of dedupeKeys) {
        const pendingId = pendingAddsRef.current.get(key);
        if (pendingId) { return pendingId; }
      }
      const task = createTask(params ?? {});
      for (const key of dedupeKeys) {
        pendingAddsRef.current.set(key, task.id);
        setTimeout(() => { pendingAddsRef.current.delete(key); }, 0);
      }
      setTasks(prev => [...prev, task]);
      if (task.url) {
        parseTask(task);
      } else {
        updateTask(task.id, { state: "error", tips: "缺少 MPD 地址，无法解析" });
      }
      return task.id;
    },
    [createTask, parseTask, updateTask]
  );
  /** addTask 引用（供 parseUrl 等早期回调使用，避免循环依赖） */
  const addTaskRef = useRef<typeof addTask | null>(null);
  addTaskRef.current = addTask;

  /** 从表单解析 URL：创建新任务并解析（保留原有签名） */
  const parseUrl = useCallback(
    async (mpdUrl: string) => {
      if (!mpdUrl) { return; }
      await addTaskRef.current?.({ url: mpdUrl });
    },
    []
  );

  /** 切换当前任务中某轨道的选中态 */
  const toggleTrack = useCallback((id: string) => {
    const activeId = activeTaskIdRef.current;
    if (!activeId) { return; }
    setTasks(prev =>
      prev.map(t => {
        if (t.id !== activeId) { return t; }
        const tracks = t.tracks.map(x =>
          x.id === id ? { ...x, selected: !x.selected } : x
        );
        return {
          ...t,
          tracks,
          selectedIds: tracks.filter(x => x.selected).map(x => x.id)
        };
      })
    );
  }, []);

  /** 切换当前任务的预览轨道：更新 textarea/init/count */
  const selectPreview = useCallback(
    (type: TrackType, id: string) => {
      const task = getActiveTask();
      if (!task?.manifest) { return; }
      const track = task.tracks.find(t => t.id === id && t.type === type);
      updateTask(task.id, {
        previewType: type,
        previewId: id,
        segmentText: getSegmentText(task.manifest, type, id),
        initUri: getInitUri(task.manifest, type, id),
        countText: track ? countInfo(track.segmentCount, task.duration) : ""
      });
    },
    [getActiveTask, updateTask]
  );

  /** 开始下载当前任务：未解析时先解析（解析完成后自动开始） */
  const startDownload = useCallback(async () => {
    const task = getActiveTask();
    if (!task) { return; }
    if (!task.manifest) {
      if (task.state === "parsing") { return; }
      task.runtime.autoDown = true;
      await parseTask(task);
      return;
    }
    await startTaskDownload(task.id);
  }, [getActiveTask, parseTask, startTaskDownload]);

  /** 停止当前任务下载 */
  const stopDownload = useCallback(() => {
    const task = getActiveTask();
    if (task) { stopTask(task.id); }
  }, [getActiveTask, stopTask]);

  /**
   * 转换当前预览轨道为 m3u8 并在新标签页打开 m3u8.html
   * （对应原版 #videoToM3u8/#audioToM3u8 的 chrome.tabs.create 逻辑）
   */
  const convertToM3U8 = useCallback(() => {
    const task = getActiveTask();
    if (!task?.manifest || !task.previewId) { return; }
    const content = toM3U8(task.manifest, task.previewType, task.previewId);
    chrome.tabs.getCurrent(tabs => {
      if (!tabs?.id) { return; }
      (chrome.storage.session ?? chrome.storage.local).set({
        m3u8Content: content,
        mediaInfo: `${task.previewType}: ${
          task.tracks.find(t => t.id === task.previewId)?.label || ""
        }`
      });
      chrome.tabs.create({ url: `tabs/m3u8.html?getId=${tabs.id}` });
    });
  }, [getActiveTask]);

  /** 任务变更持久化：防抖写回 storage.local（只有主实例写回） */
  useEffect(() => {
    if (!gReady || !restoredRef.current || !isPrimary) { return; }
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
  }, [gReady, tasks, persistTasks, isPrimary]);

  /**
   * 首次加载：先恢复持久化的任务记录，再处理 URL 参数任务，最后清理 URL 参数。
   * 副实例不恢复/不处理 URL 参数（接管 reload 后由新主实例重建任务）
   */
  useEffect(() => {
    if (!gReady || !isPrimary) { return; }
    let cancelled = false;
    (async () => {
      const params = new URL(location.href).searchParams;
      const url = params.get("url") || "";
      const tabUrl = params.get("tabUrl") || "";
      const title = params.get("title") || "";
      const requestId = params.get("requestId") || "";
      // 侧边栏「下载」入口按全局设置传 autoDown=1：解析完成后自动开始
      const autoDown =
        params.get("autoDown") === "1" || params.get("autoDown") === "true";
      const requestHeaders = parseHeaders(params.get("requestHeaders"));

      const restored = await restoreTasks();
      if (cancelled) { return; }
      let list = restored;
      let urlTask: MpdTask | null = null;
      // URL 参数任务：与已恢复任务重复（同 requestId 或同 URL）时忽略
      const dup = url
        ? restored.find(t =>
          (requestId &&
            t.requestId &&
            String(t.requestId) === String(requestId)) ||
          (t.url && t.url === url)
        )
        : null;
      if (url && !dup) {
        urlTask = createTask({
          url,
          tabUrl,
          title,
          requestId,
          requestHeaders,
          autoDown
        });
        list = [...restored, urlTask];
      }
      setTasks(list);
      // 恢复完成，允许后续任务变更写回 storage
      restoredRef.current = true;
      if (urlTask) {
        // 默认展开首个 URL 任务，保持原单任务页的直观体验
        setActiveTaskId(urlTask.id);
        parseTask(urlTask);
      }
      // 清理 URL 查询参数（保留路径）：后续刷新不再用旧参数重建任务
      if (location.search) {
        history.replaceState(null, "", location.pathname);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gReady, isPrimary]);

  /** 监听 popup 的追加任务消息 */
  useEffect(() => {
    const listener = (
      msg: any,
      sender: any,
      sendResponse: (resp: any) => void
    ) => {
      if (msg?.Message === "mpdAddTask" && msg.params) {
        // 副实例不接收任务：不回响应，调用方会兜底新开并接管，避免任务落在不保存记录的页面
        if (!isPrimary) { return; }
        // 已存在的任务（同 requestId / 同 URL）不再追加，回传 duplicate + state 供调用方提示
        const p = msg.params;
        const dup = tasksRef.current.find(t =>
          (p?.requestId && t.requestId && String(t.requestId) === String(p.requestId)) ||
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
  }, [addTask, isPrimary]);

  /**
   * 页面关闭前：有未完成的任务时弹原生"确认离开"（浏览器只显示通用文案）；
   * 真正卸载（pagehide）时才写回记录并停止下载——用户取消关闭时任务必须继续
   */
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      // 解析/排队/下载/合并 都视为"内容没有下载完"
      const unfinished = tasksRef.current.some(t =>
        t.state === "parsing" || t.state === "queued" ||
        t.state === "downloading" || t.state === "merging"
      );
      if (!unfinished) { return; }
      e.preventDefault();
      e.returnValue = "";
    };
    const onPageHide = () => {
      if (isPrimary) {
        persistTasks(tasksRef.current);
      }
      for (const task of tasksRef.current) {
        task.runtime.stopFlag = true;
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
    ready: gReady && (isPrimary || secondary != null),
    secondary,
    takeOverPrimary,
    focusPrimaryPage,
    tasks,
    activeTaskId,
    setActiveTaskId,
    addTask,
    closeTask,
    retryTask,
    restartTask,
    stopAllDownload,
    closeAllTasks,
    parsing: activeTask?.state === "parsing",
    mpdUrl: activeTask?.url ?? "",
    title: activeTask?.title ?? "",
    requestId: activeTask?.requestId ?? "",
    manifest: activeTask?.manifest ?? null,
    tracks: activeTask?.tracks ?? [],
    drm: activeTask?.drm ?? [],
    duration: activeTask?.duration ?? 0,
    previewType: activeTask?.previewType ?? "video",
    previewId: activeTask?.previewId ?? "",
    segmentText: activeTask?.segmentText ?? "",
    initUri: activeTask?.initUri,
    countText: activeTask?.countText ?? "",
    downloadState: activeTask?.state ?? "idle",
    downloadProgress: activeTask?.progress ?? 0,
    error: activeTask?.state === "error" ? activeTask.tips : "",
    parseUrl,
    toggleTrack,
    selectPreview,
    startDownload,
    stopDownload,
    convertToM3U8
  };

  return (
    <StoreContext.Provider value={value}>
      {props.children}
    </StoreContext.Provider>
  );
}

/** 获取 MPD store */
export function useMpdStore(): StoreValue {
  const ctx = useContext(StoreContext);
  if (!ctx) {
    throw new Error("useMpdStore 必须在 MpdStoreProvider 内使用");
  }
  return ctx;
}
