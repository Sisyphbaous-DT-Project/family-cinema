package main

// 番剧"下载到盒子"：前端在番剧播放页选几集（或整部），选好存到哪（新建文件夹 / 并入已有文件夹），
// 盒子同时处理 2 集：解析视频地址 → 下载（分段视频拼成 mp4）→ 存成"第NN集.mp4"，下好一集就重扫片库，
// 指定的 Bangumi 封面独立后台保存。任务并进 ListTasks（和 BT 下载同一张任务表）：片库页"盒子正在下载"
// 卡片、片库管理的下载任务页都能看进度、能停。任务只在内存里（和 BT 任务一样，盒子重启就没了）。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	animeapi "media-server/internal/anime/api"
	"media-server/internal/anime/dl"
	"media-server/internal/anime/hls"
	"media-server/internal/anime/resolve"
	"media-server/internal/anime/rules"
)

const (
	animeDLMinFree     = 2 << 30          // 剩余空间少于 2GB 就不下了（分段 + 拼好的 mp4 会临时占两份）
	animeDLWaitPhone   = 20 * time.Minute // 要手机解析的站，最多等手机这么久
	animeDLKeepHistory = 30               // 任务表里最多留多少个已结束的番剧下载任务
)

type animeDLEpisode struct {
	Label string // 第05集
	File  string // 第05集.mp4
	URL   string // 播放页地址
}

type animeDLTask struct {
	info TorrentTask // 给任务表看的那份（受 animeDL.mu 保护）
	rule string
	// 排进队时拿到的规则，整个任务都用它：排队期间规则可能被每日同步下架，开始时再按名字取会取到空的
	ruleObj *rules.Rule
	ref     string
	cover   *animeCoverSelection // 本次选定的封面；重试沿用，info.Cover 只放已落盘的路径
	eps     []animeDLEpisode     // 受 animeDL.mu 保护：重试时往运行中的任务追加
	ctx     context.Context
	cancel  context.CancelFunc
	queued  bool
	closing bool // 已经收尾，不再接收追加的重试集（受 animeDL.mu 保护）
	// 已经点了重试、还没轮到开始的集（受 animeDL.mu 保护）：防止连点两次把同一集排两遍
	retrying   map[string]bool
	accel      atomic.Bool   // 下载中也可切换；每集下一拍读取
	accelSlots chan struct{} // MP4 分块：同一任务的两集共享 16 路总额度
	hlsSlots   chan struct{} // HLS 分段：同一任务的两集共享 64 槽容量池（具体并发由盒子/手机各自岗位配额控制）
}

var animeDL struct {
	mu    sync.Mutex
	api   *animeapi.API
	tasks []*animeDLTask // 新的在前
	wake  chan struct{}
}

// initAnimeDownload 由 mountAnime 调用：挂接口、起后台下载协程
func initAnimeDownload(mux *http.ServeMux, a *animeapi.API) {
	animeDL.api = a
	animeDL.wake = make(chan struct{}, 1)
	go animeDLWorker()
	mux.HandleFunc("POST /api/anime/download", handleAnimeDownload)
	mux.HandleFunc("POST /api/anime/download/{id}/retry", handleAnimeRetry)
	mux.HandleFunc("POST /api/anime/download/{id}/accelerate", handleAnimeAccelerate)
}

// ---- 接口 ----

type animeDLRequest struct {
	Rule       string               `json:"rule"`
	Ref        string               `json:"ref"`      // 作品来源（详情页地址或编号），解析时当 Referer 用
	Title      string               `json:"title"`    // 番名
	Category   string               `json:"category"` // 新建文件夹时放哪类：series（默认）/ movie
	Folder     string               `json:"folder"`   // 新建文件夹的名字（空则用番名）
	TargetID   string               `json:"targetId"` // 非空：并入这个已有条目的文件夹（分类跟着它）
	Cover      *animeCoverSelection `json:"cover,omitempty"`
	Accelerate bool                 `json:"accelerate,omitempty"`
	Episodes   []struct {
		Name  string `json:"name"`
		URL   string `json:"url"`
		Index int    `json:"index"` // 在这条线路里的位置（从 0 起），集名里认不出集数时用它
	} `json:"episodes"`
}

// POST /api/anime/download
func handleAnimeDownload(w http.ResponseWriter, r *http.Request) {
	var req animeDLRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeAnimeDLError(w, "请求格式不对")
		return
	}
	rule := animeDL.api.Rule(req.Rule)
	if rule == nil || rule.Unsupported() != "" {
		writeAnimeDLError(w, "这个片源用不了")
		return
	}
	if len(req.Episodes) == 0 {
		writeAnimeDLError(w, "还没选要下载的集")
		return
	}
	if len(req.Episodes) > 500 {
		writeAnimeDLError(w, "一次选的集太多了")
		return
	}

	// 存到哪：并入已有文件夹，或在番剧/电影电视剧下新建
	cfg := currentConfig()
	var dir, category, title string
	if id := strings.TrimSpace(req.TargetID); id != "" {
		it := FindItem(id)
		if it == nil {
			writeAnimeDLError(w, "要放进去的文件夹不见了，请重新选")
			return
		}
		if !it.IsDir {
			writeAnimeDLError(w, "选的是单个文件，不是文件夹，请换一个")
			return
		}
		dir, category, title = it.Path, it.Category, it.Title
	} else {
		category = req.Category
		if category != "movie" {
			category = "series"
		}
		name := strings.TrimSpace(req.Folder)
		if name == "" {
			name = strings.TrimSpace(req.Title)
		}
		name = sanitizeDirName(name)
		if name == "." || name == ".." {
			name = "未命名"
		}
		root := cfg.SeriesRoot
		if category == "movie" {
			root = cfg.MovieRoot
		}
		dir, title = filepath.Join(root, name), name
	}

	// 每集的文件名；文件夹里已经有这一集（或别的任务正在下）就跳过
	have := existingEpisodes(dir)
	busy := downloadingFiles(dir)
	var eps []animeDLEpisode
	seen := map[string]bool{}
	skipped := 0
	for _, e := range req.Episodes {
		if !strings.HasPrefix(e.URL, "http://") && !strings.HasPrefix(e.URL, "https://") {
			continue
		}
		n := episodeNumber(e.Name, e.Index)
		label := fmt.Sprintf("第%02d集", n)
		file := label + ".mp4"
		if have[n] || busy[file] || seen[file] {
			skipped++
			continue
		}
		seen[file] = true
		eps = append(eps, animeDLEpisode{Label: label, File: file, URL: e.URL})
	}
	if len(eps) == 0 {
		if skipped > 0 {
			startAnimeCover(dir, req.Cover)
		}
		animeDLJSON(w, map[string]any{"ok": true, "queued": 0, "skipped": skipped, "dir": title})
		return
	}

	t := newAnimeDLTask(rule, req.Ref, title, category, dir, eps)
	t.cover = req.Cover
	t.accel.Store(req.Accelerate)
	t.info.AccelEnabled, t.info.AccelSupported = req.Accelerate, true
	animeDL.mu.Lock()
	animeDL.tasks = append([]*animeDLTask{t}, animeDL.tasks...)
	trimAnimeDLHistory()
	animeDL.mu.Unlock()
	startAnimeCover(dir, t.cover)
	select {
	case animeDL.wake <- struct{}{}:
	default:
	}
	animeDLJSON(w, map[string]any{"ok": true, "id": t.info.ID, "queued": len(eps), "skipped": skipped, "dir": title})
}

func writeAnimeDLError(w http.ResponseWriter, msg string) {
	animeDLJSON(w, map[string]any{"ok": false, "error": msg})
}

// POST /api/anime/download/{id}/accelerate body: {"enabled":true}
// 只改变后续工人的数量，不停止任务；已写好的分块和 MP4 前缀都保留。
func handleAnimeAccelerate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
		writeAnimeDLError(w, "请求格式不对")
		return
	}
	animeDL.mu.Lock()
	defer animeDL.mu.Unlock()
	for _, t := range animeDL.tasks {
		if t.info.ID != r.PathValue("id") {
			continue
		}
		if t.info.Status != "running" {
			writeAnimeDLError(w, "任务已经结束了")
			return
		}
		if req.Enabled && !t.info.AccelSupported {
			writeAnimeDLError(w, t.info.AccelReason)
			return
		}
		t.accel.Store(req.Enabled)
		t.info.AccelEnabled = req.Enabled
		animeDLJSON(w, map[string]any{"ok": true, "enabled": req.Enabled, "phones": len(animeDL.api.RelayNodes())})
		return
	}
	writeAnimeDLError(w, "这个下载任务已经不在了")
}

// newAnimeDLTask 建一个排队中的番剧下载任务
func newAnimeDLTask(rule *rules.Rule, ref, title, category, dir string, eps []animeDLEpisode) *animeDLTask {
	ctx, cancel := context.WithCancel(context.Background())
	files := make([]string, len(eps))
	for i := range eps {
		files[i] = eps[i].File
	}
	return &animeDLTask{
		info: TorrentTask{
			ID: "anime-" + strconv.FormatInt(time.Now().UnixNano(), 36), Name: title, Category: category,
			TargetDir: dir, Status: "running", Stage: "排队中，前面的下完就开始", CreatedAt: time.Now().Unix(),
			AnimeRule: rule.Name, AnimeRef: ref, AnimeFiles: files,
		},
		rule: rule.Name, ruleObj: rule, ref: ref, eps: eps, ctx: ctx, cancel: cancel, queued: true,
		retrying: map[string]bool{}, accelSlots: make(chan struct{}, 16), hlsSlots: make(chan struct{}, 64),
	}
}

// POST /api/anime/download/{id}/retry  body: {"files":["第03集.mp4"]}（不传 files = 所有失败的集）
// 任务还在跑就直接追加到它的队列（不用排在别的任务后面）；已经结束就新开一个只含这几集的任务。
func handleAnimeRetry(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req struct {
		Files []string `json:"files"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req)
	want := make(map[string]bool, len(req.Files))
	for _, f := range req.Files {
		want[f] = true
	}

	animeDL.mu.Lock()
	var t *animeDLTask
	for _, x := range animeDL.tasks {
		if x.info.ID == id {
			t = x
			break
		}
	}
	if t == nil {
		animeDL.mu.Unlock()
		writeAnimeDLError(w, "这个下载任务已经不在了，刷新页面看看")
		return
	}
	failed := make(map[string]bool, len(t.info.AnimeFailedFiles))
	for _, f := range t.info.AnimeFailedFiles {
		failed[f] = true
	}
	// 同一个文件只取一份：老版本重试留下的重复项还在 t.eps 里，不能照着再抄一遍
	var eps []animeDLEpisode
	uniq := make(map[string]bool, len(t.info.AnimeFailedFiles))
	for _, ep := range t.eps {
		if !failed[ep.File] || (len(want) > 0 && !want[ep.File]) || uniq[ep.File] {
			continue
		}
		uniq[ep.File] = true
		eps = append(eps, ep)
	}
	if len(eps) == 0 {
		animeDL.mu.Unlock()
		writeAnimeDLError(w, "没有要重试的集")
		return
	}
	name, dir, cover, accelEnabled := t.info.Name, t.info.TargetDir, t.cover, t.info.AccelEnabled
	if t.info.Status == "running" && !t.closing {
		// 已经在下载/等着拼/刚点过重试的集不再排第二遍，否则同一集会被同时下好几份
		busy := make(map[string]bool, len(t.info.AnimeActive))
		for _, a := range t.info.AnimeActive {
			busy[a.File] = true
		}
		retried := make(map[string]bool, len(eps))
		queued := 0
		for _, ep := range eps {
			retried[ep.File] = true
			if busy[ep.File] || t.retrying[ep.File] {
				continue
			}
			t.retrying[ep.File] = true
			t.eps = append(t.eps, ep)
			queued++
		}
		t.info.AnimeFailedFiles = slices.DeleteFunc(t.info.AnimeFailedFiles, func(f string) bool { return retried[f] })
		t.info.AnimeFailures = slices.DeleteFunc(t.info.AnimeFailures, func(f AnimeFailure) bool { return retried[f.File] })
		if queued == 0 {
			animeDL.mu.Unlock()
			writeAnimeDLError(w, "这一集已经在队列里了，等它下完就行")
			return
		}
		animeDL.mu.Unlock()
		startAnimeCover(dir, cover)
		animeDLJSON(w, map[string]any{"ok": true, "id": id, "queued": queued, "dir": name})
		return
	}
	ruleName, ref, category := t.rule, t.ref, t.info.Category
	animeDL.mu.Unlock()

	// 已经结束的任务：新开一个只含这几集的任务，已经下好的跳过
	eps = slices.DeleteFunc(eps, func(ep animeDLEpisode) bool {
		st, err := os.Stat(filepath.Join(dir, ep.File))
		return err == nil && st.Size() > 0
	})
	if len(eps) == 0 {
		writeAnimeDLError(w, "这些集已经在文件夹里了")
		return
	}
	rule := animeDL.api.Rule(ruleName) // 重新开的任务用现在的规则（可能已经更新过）
	if rule == nil {
		writeAnimeDLError(w, "这个片源用不了")
		return
	}
	nt := newAnimeDLTask(rule, ref, name, category, dir, eps)
	nt.cover = cover
	nt.accel.Store(accelEnabled)
	nt.info.AccelEnabled, nt.info.AccelSupported = accelEnabled, true
	animeDL.mu.Lock()
	animeDL.tasks = append([]*animeDLTask{nt}, animeDL.tasks...)
	trimAnimeDLHistory()
	animeDL.mu.Unlock()
	startAnimeCover(dir, nt.cover)
	select {
	case animeDL.wake <- struct{}{}:
	default:
	}
	animeDLJSON(w, map[string]any{"ok": true, "id": nt.info.ID, "queued": len(eps), "dir": name})
}

// reEpisodeName 集名本身就是集数：第5集 / 第05话 / EP05 / 05 / 5
var reEpisodeName = regexp.MustCompile(`^(?:第\s*)?(?:(?i:ep?)\s*)?0*(\d{1,4})\s*(?:集|话|話)?$`)

// episodeNumber 从集名认集数，认不出（如"前篇""1080P"）就用它在线路里的位置
func episodeNumber(name string, index int) int {
	if m := reEpisodeName.FindStringSubmatch(strings.TrimSpace(name)); m != nil {
		if n, err := strconv.Atoi(m[1]); err == nil && n > 0 {
			return n
		}
	}
	if index < 0 {
		index = 0
	}
	return index + 1
}

// existingEpisodes 文件夹里已有视频的集数
func existingEpisodes(dir string) map[int]bool {
	out := map[int]bool{}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return out
	}
	for _, e := range entries {
		if e.IsDir() || !videoExts[strings.ToLower(filepath.Ext(e.Name()))] {
			continue
		}
		if n := parseEpisodeIndex(e.Name()); n > 0 {
			out[n] = true
		}
	}
	return out
}

// downloadingFiles 还没下完的番剧任务里，要往 dir 里放的文件
func downloadingFiles(dir string) map[string]bool {
	out := map[string]bool{}
	animeDL.mu.Lock()
	defer animeDL.mu.Unlock()
	for _, t := range animeDL.tasks {
		if t.info.TargetDir != dir || t.info.Status != "running" {
			continue
		}
		for _, e := range t.eps {
			out[e.File] = true
		}
	}
	return out
}

// trimAnimeDLHistory 已结束的任务只留最近 animeDLKeepHistory 个（调用方持锁）
func trimAnimeDLHistory() {
	ended := 0
	kept := animeDL.tasks[:0]
	for _, t := range animeDL.tasks {
		if t.info.Status != "running" {
			ended++
			if ended > animeDLKeepHistory {
				continue
			}
		}
		kept = append(kept, t)
	}
	animeDL.tasks = kept
}

// ---- 和 BT 任务表合并 ----

// animeTaskList 番剧下载任务（新的在前），并进 ListTasks
func animeTaskList() []TorrentTask {
	animeDL.mu.Lock()
	defer animeDL.mu.Unlock()
	out := make([]TorrentTask, 0, len(animeDL.tasks))
	for _, t := range animeDL.tasks {
		out = append(out, t.info)
	}
	return out
}

// clearFinishedAnimeTasks 清理已结束的番剧任务，正在排队或下载的保留
func clearFinishedAnimeTasks() int {
	animeDL.mu.Lock()
	defer animeDL.mu.Unlock()
	n := 0
	kept := animeDL.tasks[:0]
	for _, t := range animeDL.tasks {
		if t.info.Status == "running" {
			kept = append(kept, t)
		} else {
			n++
		}
	}
	animeDL.tasks = kept
	return n
}

// stopAnimeTask 停止番剧下载任务；不是番剧任务返回 false（交给 BT 那边处理）
func stopAnimeTask(id string) bool {
	animeDL.mu.Lock()
	defer animeDL.mu.Unlock()
	for _, t := range animeDL.tasks {
		if t.info.ID != id {
			continue
		}
		if t.info.Status == "running" {
			t.cancel()
			if t.queued { // 还没开始的直接标停止；在下的由后台协程收尾
				t.info.Status, t.info.Stage, t.info.FinishedAt = "stopped", "", time.Now().Unix()
			}
		}
		return true
	}
	return false
}

// ---- 后台下载 ----

func animeDLWorker() {
	for {
		t := nextAnimeDLTask()
		if t == nil {
			<-animeDL.wake
			continue
		}
		runAnimeDLTask(t)
	}
}

// nextAnimeDLTask 最早排进来、还在等的任务
func nextAnimeDLTask() *animeDLTask {
	animeDL.mu.Lock()
	defer animeDL.mu.Unlock()
	for i := len(animeDL.tasks) - 1; i >= 0; i-- {
		t := animeDL.tasks[i]
		if t.queued && t.info.Status == "running" {
			t.queued = false
			return t
		}
	}
	return nil
}

func (t *animeDLTask) update(f func(i *TorrentTask)) {
	animeDL.mu.Lock()
	f(&t.info)
	animeDL.mu.Unlock()
}

// AnimeFailure 某一集没下成的原因（片库页的问号悬停显示）
type AnimeFailure struct {
	File    string `json:"file"`
	Message string `json:"message"`
}

// AnimeActiveEp 正在处理的一集（任务表里给前端画每集进度）
type AnimeActiveEp struct {
	File          string  `json:"file"`
	State         string  `json:"state"` // resolving 找地址 | phone 等手机 | running 下载中 | mergewait 等着拼 | merging 拼接中
	Progress      float64 `json:"progress"`
	MergeProgress float64 `json:"mergeProgress"`
	MergeFinal    bool    `json:"mergeFinal,omitempty"`
}

// animeDLParallel 同时下几集（2 集；未开加速时每集里同时拉 6 个分段，开加速后盒子直连可到 16 路）。
// 一集在拼接（读写硬盘）时另一集照样在下（吃网络），比一集一集来快不少；再多容易被片源站限流。
const animeDLParallel = 2

var animeDLScanMu sync.Mutex

// animeDLMergeSlot 同一时间只拼一集：拼接主要在读写移动硬盘，两集同时拼反而更慢、整台盒子都跟着卡
// （实测两集一起拼 4 分多钟）；排队的那集等着，另一个工位照样下载下一集
var animeDLMergeSlot = make(chan struct{}, 1)

// animeDLSlot 一个工位正在处理的那集
type animeDLSlot struct {
	idx        int
	ep         animeDLEpisode
	state      string
	frac       float64
	mergeFrac  float64
	mergeFinal bool
	bytes      int64
	traffic    *accelTraffic
}

// animeDLRun 一个任务跑起来以后的汇总状态（受 animeDL.mu 保护）
var animeDLAfterWorkersDoneHook func(*animeDLTask) // 测试钩子：每批下载工位汇合后、重查队列与关窗前调用；生产恒为 nil

type animeDLRun struct {
	t         *animeDLTask
	bytesBase int64 // 已下好的集的总大小
	active    []*animeDLSlot
	lastBytes int64
	lastAt    time.Time
}

// sync 把各工位的状态汇总进任务表那份（调用方持有 animeDL.mu）
func (r *animeDLRun) sync(x *TorrentTask) {
	// 分母用"这部一共要下几集"（AnimeFiles），重试追加的只是同一集的另一份排队记录，不能把总集数算多
	total := len(x.AnimeFiles)
	if total == 0 {
		total = len(r.t.eps)
	}
	sort.Slice(r.active, func(i, j int) bool { return r.active[i].idx < r.active[j].idx })
	// 基数按去重的成功+失败文件数算，运行中重试同一集不会重复累加导致进度超过 100%
	sum, bytes := float64(len(x.Files)+len(x.AnimeFailedFiles)), r.bytesBase
	x.AnimeActive = x.AnimeActive[:0]
	var parts []string
	phone, downloading := false, false
	now := time.Now()
	accelSpeed, phoneSpeed := 0.0, 0.0
	connections := 0
	activePhones := map[string]bool{}
	for _, a := range r.active {
		sum += a.frac * 0.98
		bytes += a.bytes
		x.AnimeActive = append(x.AnimeActive, AnimeActiveEp{
			File: a.ep.File, State: a.state, Progress: a.frac * 100,
			MergeProgress: a.mergeFrac * 100, MergeFinal: a.mergeFinal,
		})
		switch a.state {
		case "phone":
			parts, phone = append(parts, "等手机帮忙找"+a.ep.Label+"的视频地址"), true
		case "resolving":
			parts = append(parts, "正在找"+a.ep.Label+"的视频地址")
		case "mergewait":
			parts = append(parts, a.ep.Label+"下好了，等着拼接")
		case "merging":
			if a.mergeFinal {
				parts = append(parts, "正在给"+a.ep.Label+"写入视频目录")
			} else {
				parts = append(parts, fmt.Sprintf("正在把%s拼成完整视频 · %d%%", a.ep.Label, int(a.mergeFrac*100)))
			}
		default:
			parts = append(parts, fmt.Sprintf("正在下载%s · %d%%", a.ep.Label, int(a.frac*100)))
		}
		if a.state == "running" {
			downloading = true
		}
		if a.traffic != nil {
			as, ps, _, conn := a.traffic.rates(now, a.state == "running")
			accelSpeed += as
			phoneSpeed += ps
			connections += conn
			for id := range a.traffic.recentPhones(now) {
				activePhones[id] = true
			}
		}
	}
	x.AccelSpeedKBs, x.PhoneSpeedKBs = accelSpeed, phoneSpeed
	x.AccelPhones, x.AccelConnections = len(activePhones), connections
	if !x.AccelEnabled {
		x.AccelSpeedKBs, x.PhoneSpeedKBs, x.AccelPhones = 0, 0, 0
	}
	x.Progress = sum / float64(total) * 100
	x.BytesDone = bytes
	if len(parts) > 0 {
		x.Stage = strings.Join(parts, "，") + fmt.Sprintf("（已完成 %d/%d 集）", len(x.Files), total)
		if phone {
			x.Stage += "，请打开手机上的 App"
		}
	}
	if !downloading {
		// 找地址、等拼接、拼接都不消耗下载带宽；重算基线，别让最后一次速度一直挂着。
		x.SpeedKBs = 0
		r.lastBytes, r.lastAt = bytes, now
	} else if el := now.Sub(r.lastAt); el >= time.Second {
		if bytes >= r.lastBytes {
			x.SpeedKBs = float64(bytes-r.lastBytes) / 1024 / el.Seconds()
		}
		r.lastBytes, r.lastAt = bytes, now
	}
}

// set 改工位状态并汇总（f 在锁里执行）
func (r *animeDLRun) set(f func()) {
	r.t.update(func(x *TorrentTask) {
		f()
		r.sync(x)
	})
}

type animeMergeJob struct {
	slot  *animeDLSlot
	work  string
	merge func() error
}

func runAnimeDLTask(t *animeDLTask) {
	cfg := currentConfig()
	workRoot := filepath.Join(cfg.CacheDir, "anime-dl", t.info.ID)
	defer os.RemoveAll(workRoot)
	rule := t.ruleObj
	run := &animeDLRun{t: t, lastAt: time.Now()}

	var (
		mu      sync.Mutex // 管 next / fails / okN / stop / stopMsg
		next    int
		fails   []string
		okN     int
		stop    bool   // 规则没了、硬盘满了：后面的集都不下了
		stopMsg string // 停下的原因，收尾时记到没开始的集上
	)
	fail := func(sl *animeDLSlot, msg string) {
		mu.Lock()
		fails = append(fails, sl.ep.Label+"："+msg)
		mu.Unlock()
		run.set(func() {
			run.active = slices.DeleteFunc(run.active, func(a *animeDLSlot) bool { return a == sl })
			if !slices.Contains(t.info.AnimeFailedFiles, sl.ep.File) {
				t.info.AnimeFailedFiles = append(t.info.AnimeFailedFiles, sl.ep.File)
			}
			// 同一个文件只留最新一条原因，免得前端画出好几行一模一样的"失败"
			t.info.AnimeFailures = slices.DeleteFunc(t.info.AnimeFailures, func(f AnimeFailure) bool { return f.File == sl.ep.File })
			t.info.AnimeFailures = append(t.info.AnimeFailures, AnimeFailure{File: sl.ep.File, Message: msg})
		})
	}
	// take 按顺序领下一集；该停了返回 -1
	take := func() int {
		mu.Lock()
		defer mu.Unlock()
		if stop || t.ctx.Err() != nil {
			return -1
		}
		if rule == nil {
			stop, stopMsg = true, "片源规则不见了"
			return -1
		}
		if free := diskFree(); free >= 0 && free < animeDLMinFree {
			stop, stopMsg = true, "硬盘空间不够了（剩余不到 2GB）"
			return -1
		}
		animeDL.mu.Lock()
		n := len(t.eps)
		animeDL.mu.Unlock()
		if next >= n {
			return -1
		}
		next++
		return next - 1
	}
	// finish 是拼接完成后的统一收尾：入库、清临时文件、更新进度；失败的集不会影响其它集。
	finish := func(sl *animeDLSlot, work string, err error) {
		if err == nil && t.ctx.Err() == nil {
			err = placeFile(filepath.Join(work, "out.mp4"), filepath.Join(t.info.TargetDir, sl.ep.File))
		}
		os.RemoveAll(work)
		if err != nil || t.ctx.Err() != nil {
			if t.ctx.Err() == nil {
				fail(sl, err.Error())
			} else {
				run.set(func() {
					run.active = slices.DeleteFunc(run.active, func(a *animeDLSlot) bool { return a == sl })
				})
			}
			return
		}
		var size int64
		if st, statErr := os.Stat(filepath.Join(t.info.TargetDir, sl.ep.File)); statErr == nil {
			size = st.Size()
		}
		mu.Lock()
		okN++
		// 这一集之前失败过、这次重试成功了：把旧记录去掉
		fails = slices.DeleteFunc(fails, func(s string) bool {
			return strings.HasPrefix(s, sl.ep.Label+"：")
		})
		mu.Unlock()
		run.set(func() {
			run.bytesBase += size
			run.active = slices.DeleteFunc(run.active, func(a *animeDLSlot) bool { return a == sl })
			if !slices.Contains(t.info.Files, sl.ep.File) {
				t.info.Files = append(t.info.Files, sl.ep.File)
			}
		})
		animeDLScanMu.Lock()
		ScanLibrary()
		animeDLScanMu.Unlock()
	}

	// 拼接单独排队，下载工位把下载齐的一集交过来就能领下一集。
	// 队列只留一个等待位置，避免下载远快于硬盘时把整部的分段同时堆在硬盘上。
	merges := make(chan animeMergeJob, 1)
	var mergeWG sync.WaitGroup
	mergeWG.Add(1)
	go func() {
		defer mergeWG.Done()
		for job := range merges {
			err := t.ctx.Err()
			if err == nil {
				err = job.merge()
			}
			finish(job.slot, job.work, err)
		}
	}()

	worker := func() {
		for {
			i := take()
			if i < 0 {
				return // 本批没有可领的集先退出，由外层汇合后统一重查是否有追加的重试
			}
			animeDL.mu.Lock()
			ep := t.eps[i]
			// 轮到它了：从"已经排了重试"的名单里拿掉，之后由 Active 状态接管
			delete(t.retrying, ep.File)
			animeDL.mu.Unlock()
			// 文件夹里已经有这一集（重试前其实下好了，或者老版本排过重复项）：当成完成，不再下一遍
			if st, statErr := os.Stat(filepath.Join(t.info.TargetDir, ep.File)); statErr == nil && st.Size() > 0 {
				run.set(func() {
					run.bytesBase += st.Size()
					if !slices.Contains(t.info.Files, ep.File) {
						t.info.Files = append(t.info.Files, ep.File)
					}
					t.info.AnimeFailedFiles = slices.DeleteFunc(t.info.AnimeFailedFiles, func(f string) bool { return f == ep.File })
					t.info.AnimeFailures = slices.DeleteFunc(t.info.AnimeFailures, func(f AnimeFailure) bool { return f.File == ep.File })
				})
				continue
			}
			sl := &animeDLSlot{idx: i, ep: ep, state: "resolving"}
			run.set(func() { run.active = append(run.active, sl) })
			target, kind, err := resolveForDownload(t, rule, ep, func() { run.set(func() { sl.state = "phone" }) })
			if err != nil {
				if t.ctx.Err() == nil {
					fail(sl, err.Error())
				}
				continue
			}
			run.set(func() { sl.state = "running" })
			work := filepath.Join(workRoot, strconv.Itoa(i))
			out := filepath.Join(work, "out.mp4")
			accel := newEpisodeAcceleration(t, sl, target)
			if kind != "mp4" {
				accel.Slots = t.hlsSlots
			}
			merge, err := dl.Download(t.ctx, dl.Options{
				Fetch: func(ctx context.Context, rawURL, rng string) (*http.Response, error) {
					return animeDL.api.Fetch(ctx, target, rawURL, rng)
				},
				Accel: accel,
				URL:   target.URL, Kind: kind, AdBlock: target.AdBlock, WorkDir: work, Out: out, Parallel: 6,
				MergeSlot: animeDLMergeSlot,
				OnProgress: func(p dl.Progress) {
					run.set(func() {
						sl.bytes = p.Bytes
						switch {
						case p.MergeWait:
							sl.state, sl.frac = "mergewait", 1
							sl.mergeFrac, sl.mergeFinal = 0, false
						case p.Merging:
							sl.state, sl.frac = "merging", 1
							if p.MergeTotal > 0 {
								sl.mergeFrac = float64(p.MergeDone) / float64(p.MergeTotal)
							}
							sl.mergeFinal = p.MergeFinalizing
						case p.Total > 0:
							sl.frac = float64(p.Done) / float64(p.Total)
						}
					})
				},
			})
			if err != nil {
				os.RemoveAll(work)
				if t.ctx.Err() == nil {
					fail(sl, err.Error())
				}
				continue
			}
			if merge == nil {
				finish(sl, work, nil)
				continue
			}
			// 先写状态再交队列，避免拼得很快时又被“等着拼”覆盖回去。
			run.set(func() { sl.state, sl.frac = "mergewait", 1 })
			select {
			case merges <- animeMergeJob{slot: sl, work: work, merge: merge}:
			case <-t.ctx.Done():
				finish(sl, work, t.ctx.Err())
			}
		}
	}
	// 下载工位全部退出后在汇合点统一重查队列：若关窗前收到追加重试就再起一批工位处理；
	// 确认没有可处理的集才在同一临界区设 closing（与 handleAnimeRetry 同用 animeDL.mu 互斥），
	// 此后到达的重试走新开任务分支，不会塞进已退出队列。
	for {
		mu.Lock()
		nxt := next
		mu.Unlock()
		animeDL.mu.Lock()
		batchN := len(t.eps) - nxt
		animeDL.mu.Unlock()
		if batchN > animeDLParallel {
			batchN = animeDLParallel
		}
		if batchN < 1 {
			batchN = 1
		}
		var wg sync.WaitGroup
		for range batchN {
			wg.Add(1)
			go func() {
				defer wg.Done()
				worker()
			}()
		}
		wg.Wait()
		if h := animeDLAfterWorkersDoneHook; h != nil {
			h(t)
		}
		mu.Lock()
		nxt, stopNow := next, stop
		mu.Unlock()
		animeDL.mu.Lock()
		hasMore := t.ctx.Err() == nil && !stopNow && nxt < len(t.eps)
		if !hasMore {
			t.closing = true
		}
		animeDL.mu.Unlock()
		if !hasMore {
			break
		}
	}
	close(merges)
	mergeWG.Wait()

	// 中途停下（规则没了、硬盘满了）：还没开始的集记成失败，界面上能看到原因、能点重试，
	// 不能因为"没有失败的集"就当成下载完成
	mu.Lock()
	reason, from := stopMsg, next
	mu.Unlock()
	if reason != "" && t.ctx.Err() == nil {
		animeDL.mu.Lock()
		rest := slices.Clone(t.eps[min(from, len(t.eps)):])
		animeDL.mu.Unlock()
		left := 0
		run.set(func() {
			for _, ep := range rest {
				if slices.Contains(t.info.Files, ep.File) || slices.Contains(t.info.AnimeFailedFiles, ep.File) {
					continue
				}
				left++
				t.info.AnimeFailedFiles = append(t.info.AnimeFailedFiles, ep.File)
				t.info.AnimeFailures = append(t.info.AnimeFailures, AnimeFailure{File: ep.File, Message: reason + "，这一集还没开始下"})
			}
		})
		if left > 0 {
			fails = append(fails, fmt.Sprintf("%s，还有 %d 集没下", reason, left))
		}
	}

	t.update(func(x *TorrentTask) {
		x.SpeedKBs, x.FinishedAt, x.AnimeActive = 0, time.Now().Unix(), nil
		switch {
		case t.ctx.Err() != nil:
			x.Status, x.Stage = "stopped", ""
		case len(x.AnimeFailedFiles) == 0:
			x.Status, x.Stage, x.Progress = "done", "下载完成", 100
		default:
			x.Status, x.Stage = "error", ""
			x.Error = strings.Join(fails, "；")
			if okN > 0 {
				x.Error += fmt.Sprintf("（其余 %d 集已经下好了）", okN)
			}
		}
	})
}

// resolveForDownload 解析视频地址；要手机帮忙而手机不在线时，隔一会儿再试（onWait 通知界面"等手机"），最多等 animeDLWaitPhone。
// rule 用任务开头拿到的那份：规则每天会自动更新/下架，中途按名字重取可能取到空的，同一部番也不该前后集用两个版本。
func resolveForDownload(t *animeDLTask, rule *rules.Rule, ep animeDLEpisode, onWait func()) (hls.Target, string, error) {
	deadline := time.Now().Add(animeDLWaitPhone)
	for {
		ctx, cancel := context.WithTimeout(t.ctx, time.Minute)
		target, kind, err := animeDL.api.ResolveTarget(ctx, rule, ep.URL, refererOf(t.ref))
		cancel()
		if !errors.Is(err, resolve.ErrNeedWorker) {
			return target, kind, err
		}
		if time.Now().After(deadline) {
			return target, kind, errors.New("一直等不到手机 App 帮忙解析（这个站要打开手机 App 才能下）")
		}
		onWait()
		select {
		case <-time.After(15 * time.Second):
		case <-t.ctx.Done():
			return target, kind, t.ctx.Err()
		}
	}
}

// refererOf 作品来源是网址才当 Referer（接口模式规则可能只是个编号）
func refererOf(ref string) string {
	if strings.HasPrefix(ref, "http://") || strings.HasPrefix(ref, "https://") {
		return ref
	}
	return ""
}

func diskFree() int64 {
	d, err := DiskSpace()
	if err != nil {
		return -1
	}
	if v, ok := d["free"].(int64); ok {
		return v
	}
	return -1
}

// placeFile 把下好的文件挪进片库文件夹（用 BT 入库同一个 moveFile：同盘改名，跨盘复制并校验）
func placeFile(src, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	if _, err := os.Stat(dst); err == nil {
		return errors.New("文件夹里已经有同名文件了")
	}
	return moveFile(src, dst)
}

func animeDLJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(v)
}
