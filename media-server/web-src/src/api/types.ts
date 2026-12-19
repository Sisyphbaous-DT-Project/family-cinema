// 与后端 /api/anime/* 的 JSON 结构一一对应
export interface Images {
  large: string
  common: string
  medium: string
  small: string
  grid: string
}

export interface Card {
  id: number
  name: string
  name_cn: string
  date: string
  summary: string
  eps: number
  score: number
  rank: number
  images: Images
}

export interface CalendarDay {
  weekday: number // 1=周一 … 7=周日
  items: Card[]
}

export interface SearchResult {
  total: number
  offset: number
  items: Card[]
}

export interface Subject {
  id: number
  name: string
  name_cn: string
  summary: string
  date: string
  platform: string
  eps: number
  images: Images
  tags: { name: string; count: number }[]
  infobox: { key: string; value: string }[]
  rating: { rank: number; total: number; score: number }
}

export interface BgmEpisode {
  id: number
  sort: number
  name: string
  name_cn: string
  airdate: string
  duration: string
  desc: string
}

export interface RuleInfo {
  name: string
  version: string
  unsupported?: string
  manualSearch?: boolean
  adBlocker: boolean
}

// 规则每日自动更新的情况（/api/anime/rules/sync）
export interface RuleChange {
  name: string
  from?: string
  to?: string
}

// 上游有新版、这次没换成的站。kind / currentVersion 是 2026-11-03 加的，旧状态里没有
export interface RuleSkip {
  name: string
  version: string // 上游的版本
  reason: string
  kind?: string // captcha 要验证码 / invalid 引擎暂未兼容 / engine 要更新盒子程序 / download 没下载下来 / mismatch 镜像给的文件不对
  requiredApi?: number
  currentVersion?: string // 还在继续用的那一版；新站没有
}

export interface RuleSyncStatus {
  engineApi?: number
  upstreamApi?: number
  levelChecked?: string
  levelUnavailable?: boolean
  enabled: boolean
  running: boolean
  lastCheck?: string
  lastOk: boolean
  error?: string
  note?: string
  sources?: { name: string; ok: boolean; count?: number; error?: string }[]
  skipped?: RuleSkip[]
  lastChanged?: string
  updated?: RuleChange[]
  added?: RuleChange[]
  removed?: RuleChange[]
}

export interface Verification {
  id: string
  q: string
}

export interface SourceItem {
  name: string
  src: string
}

export interface Episode {
  name: string
  url: string
}

export interface Road {
  id?: string
  name: string
  episodes: Episode[]
}

export interface ResolveResult {
  status: 'ok' | 'need-worker' | 'fail'
  kind?: 'hls' | 'mp4'
  playUrl?: string
  sizeBytes?: number
  via?: 'static' | 'sniff'
  reason?: string
}
