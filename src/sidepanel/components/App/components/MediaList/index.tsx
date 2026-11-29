/**
 * 资源列表：只展示当前标签页嗅探到的资源（侧边栏作为中转页，不承载其他页资源）
 */
// @ts-nocheck
import React, { useEffect } from "react"
import { i18n } from "~lib/init"
import { useMediaStore } from "~sidepanel/store"
import { ResourceRow } from "./components/ResourceRow"

/** 渲染当前页资源列表与空态提示 */
export function MediaList() {
  const { current, refreshCurrent, blockedSite, skipped } = useMediaStore()

  // 挂载即补拉当前页增量（其他页不再加载）
  useEffect(() => {
    refreshCurrent()
  }, [refreshCurrent])

  /**
   * 按更新时间倒序（最近更新的排最前）。
   * updateTime 缺失时回退 getTime（旧数据兼容），再缺省按 0 排最后。
   */
  const byUpdateTime = (a: any, b: any) =>
    (b.updateTime ?? b.getTime ?? 0) - (a.updateTime ?? a.getTime ?? 0)
  const list = [...current.values()].sort(byUpdateTime)

  return (
    <div id="mediaList" className="container TabShow">
      {list.length === 0 && (
        <div id="Tips" className="emptyState">
          <span className="emptyPaw">🐾</span>
          <span>
            {blockedSite
              ? i18n("isBlockedSite")
              : skipped
                ? i18n.loadingData
                : i18n.noData}
          </span>
        </div>
      )}
      {list.map(data => (
        <ResourceRow key={data.requestId} data={data} />
      ))}
    </div>
  )
}
