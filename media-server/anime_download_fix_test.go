package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	animeapi "media-server/internal/anime/api"
	"media-server/internal/anime/rules"
)

// 运行中重试同一集成功后，进度按去重的成功/失败文件数算，不能超过 100%
func TestAnimeDLProgressUsesUniqueFilesAfterRetry(t *testing.T) {
	task := newAnimeDLTask(&rules.Rule{Name: "t"}, "https://example.com/1", "测试", "series", t.TempDir(), []animeDLEpisode{
		{Label: "第01集", File: "第01集.mp4", URL: "https://example.com/1"},
		{Label: "第02集", File: "第02集.mp4", URL: "https://example.com/2"},
	})
	defer task.cancel()
	task.queued = false
	task.info.Files = []string{"第01集.mp4"}
	run := &animeDLRun{t: task, lastAt: time.Now(), active: []*animeDLSlot{
		{ep: task.eps[1], frac: 0.5, state: "running"},
	}}
	run.set(func() {})
	// (1 + 0.5*0.98) / 2 * 100 = 74.5%
	if task.info.Progress < 74 || task.info.Progress > 75 {
		t.Fatalf("重试后进度计算不对: %v", task.info.Progress)
	}
	task.info.Files = []string{"第01集.mp4", "第02集.mp4"}
	run.active = nil
	run.set(func() {})
	if task.info.Progress != 100 {
		t.Fatalf("两集都成功时进度应为 100: %v", task.info.Progress)
	}
}

// 片库下载卡片后端统一过滤 kind=media
func TestDownloadingCardsExcludesMedia(t *testing.T) {
	animeDL.mu.Lock()
	oldTasks := animeDL.tasks
	dlTask := newAnimeDLTask(&rules.Rule{Name: "t"}, "1", "正在下的番", "series", t.TempDir(), nil)
	dlTask.queued = false
	dlTask.info.Status = "running"
	mediaTask := newAnimeDLTask(&rules.Rule{Name: "t"}, "1", "检查片子的声音和字幕", "series", t.TempDir(), nil)
	mediaTask.info.Kind = "media"
	mediaTask.info.Status = "processing"
	animeDL.tasks = []*animeDLTask{dlTask, mediaTask}
	animeDL.mu.Unlock()
	defer func() {
		animeDL.mu.Lock()
		animeDL.tasks = oldTasks
		animeDL.mu.Unlock()
	}()

	cards := downloadingCards("series")
	if len(cards) != 1 || cards[0].TaskID != dlTask.info.ID {
		t.Fatalf("片库下载卡片不应包含媒体检查任务: %+v", cards)
	}
}

// 可控时序竞态测试：在第1集失败、本批所有下载工位全部退出之后、加锁重查与关窗之前这一刻精确插入重试请求。
// 必须证明：① 重试确实插进了当前任务（返回同一任务 ID）；② 当前任务把它重新拉起下载落盘，而不是谎报完成。
func TestAnimeRetryInsertedAtWorkersDrainIsDownloaded(t *testing.T) {
	videoBody := append([]byte("\x00\x00\x00\x18ftypisom"), make([]byte, 8192)...)
	var dlCalls atomic.Int32
	var srv *httptest.Server
	mux := http.NewServeMux()
	mux.HandleFunc("/play/1", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `<script>var player_aaaa={"encrypt":0,"url":"%s/v1.mp4"}</script>`, srv.URL)
	})
	mux.HandleFunc("/v1.mp4", func(w http.ResponseWriter, r *http.Request) {
		rng := r.Header.Get("Range")
		// 解析器 MP4 探测固定发 bytes=0-1023；directRanged 能力探测发 bytes=0-0。
		// 这两类探测一律成功（后者回 200 让下载器走简单 direct 下载），只让真正的下载请求第1次失败、第2次成功。
		if rng != "bytes=0-1023" && rng != "bytes=0-0" {
			if dlCalls.Add(1) == 1 {
				http.Error(w, "download fails first time", http.StatusInternalServerError)
				return
			}
		}
		w.Header().Set("Content-Type", "video/mp4")
		w.Write(videoBody)
	})
	srv = httptest.NewServer(mux)
	defer srv.Close()

	rule, err := rules.ParseRule([]byte(fmt.Sprintf(`{"name":"t","version":"1","baseURL":%q,"searchURL":"x","searchList":"//a","chapterRoads":"//b"}`, srv.URL+"/")))
	if err != nil {
		t.Fatal(err)
	}
	set := rules.NewSet([]*rules.Rule{rule})
	oldAPI := animeDL.api
	animeDL.api = animeapi.New(animeapi.Deps{HTTP: srv.Client(), StreamHTTP: srv.Client(), Rules: set, CacheDir: t.TempDir(), AllowPrivate: true})
	defer func() { animeDL.api = oldAPI }()
	oldCfg := cfg
	cfg.CacheDir = t.TempDir()
	defer func() { cfg = oldCfg }()

	targetDir := t.TempDir()
	task := newAnimeDLTask(rule, srv.URL+"/detail", "测试番", "series", targetDir, []animeDLEpisode{
		{Label: "第01集", File: "第01集.mp4", URL: srv.URL + "/play/1"},
	})
	animeDL.mu.Lock()
	oldTasks := animeDL.tasks
	animeDL.tasks = append([]*animeDLTask{task}, animeDL.tasks...)
	animeDL.mu.Unlock()
	defer func() {
		task.cancel()
		animeDL.mu.Lock()
		animeDL.tasks = oldTasks
		animeDL.mu.Unlock()
	}()

	var hookFired atomic.Bool
	var hookOK, hookSameID bool
	animeDLAfterWorkersDoneHook = func(tk *animeDLTask) {
		if tk != task || !hookFired.CompareAndSwap(false, true) {
			return
		}
		req := httptest.NewRequest(http.MethodPost, "/api/anime/download/"+task.info.ID+"/retry", strings.NewReader(`{"files":["第01集.mp4"]}`))
		req.SetPathValue("id", task.info.ID)
		w := httptest.NewRecorder()
		handleAnimeRetry(w, req)
		var resp map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err == nil {
			hookOK, _ = resp["ok"].(bool)
			hookSameID = resp["id"] == task.info.ID
		}
	}
	defer func() { animeDLAfterWorkersDoneHook = nil }()

	runAnimeDLTask(task)

	if !hookFired.Load() || !hookOK || !hookSameID {
		t.Fatalf("测试钩子未能在关窗前把重试插入当前任务: fired=%v ok=%v sameID=%v", hookFired.Load(), hookOK, hookSameID)
	}
	if task.info.Status != "done" {
		t.Fatalf("重试成功后任务应为 done: status=%s err=%s failed=%v", task.info.Status, task.info.Error, task.info.AnimeFailedFiles)
	}
	got, err := os.ReadFile(filepath.Join(targetDir, "第01集.mp4"))
	if err != nil || string(got) != string(videoBody) {
		t.Fatalf("重试插入后文件必须真实下载到目标目录: len=%d err=%v", len(got), err)
	}
	if dlCalls.Load() != 2 {
		t.Fatalf("视频实际下载应恰好第1次失败+第2次成功共 2 次，实际 %d", dlCalls.Load())
	}
}
