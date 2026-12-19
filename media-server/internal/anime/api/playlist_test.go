package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"media-server/internal/anime/dl"
	"media-server/internal/anime/hls"
	"media-server/internal/anime/rules"
	"media-server/internal/anime/sniff"
)

// 只有手机的 POST 请求能拿到根清单。代理、估算和下载都不得改成 GET 重放。
func TestCapturedPlaylist(t *testing.T) {
	var replay atomic.Int32
	src := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/watch":
			io.WriteString(w, "<html></html>")
		case "/video/generate":
			replay.Add(1)
			w.WriteHeader(405)
		case "/init":
			io.WriteString(w, "....ftypINIT")
		case "/video/part.m4s":
			io.WriteString(w, "PART")
		default:
			http.NotFound(w, r)
		}
	}))
	defer src.Close()
	dir := t.TempDir()
	rule := &rules.Rule{Name: "demo", BaseURL: src.URL}
	a := New(Deps{HTTP: src.Client(), StreamHTTP: src.Client(), AllowPrivate: true, CacheDir: dir, Rules: rules.NewSet([]*rules.Rule{rule})})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	a.hub.Poll(ctx, "phone", time.Millisecond)
	ep := src.URL + "/watch"
	ready := make(chan error, 1)
	go func() {
		_, _, err := a.ResolveTarget(ctx, rule, ep, "")
		ready <- err
	}()
	job := a.hub.Poll(ctx, "phone", 2*time.Second)
	if job == nil || !job.AcceptPlaylist {
		t.Fatal("未派发清单任务")
	}
	const body = "#EXTM3U\n#EXT-X-MAP:URI=\"../init\"\n#EXTINF:4,\npart.m4s\n#EXT-X-ENDLIST"
	report, _ := json.Marshal(sniff.Result{JobID: job.ID, OK: true, URL: src.URL + "/video/generate", Method: "POST", Kind: "hls", Playlist: body})
	w := httptest.NewRecorder()
	a.handleWorkerResult(w, httptest.NewRequest("POST", "/api/anime/worker/result", bytes.NewReader(report)))
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if err := <-ready; err != nil {
		t.Fatal(err)
	}
	target, kind, err := a.ResolveTarget(ctx, rule, ep, "")
	if err != nil || kind != "hls" || target.PlaylistID == 0 {
		t.Fatal("未复用捕获的清单", err)
	}
	play := a.resolver.Resolve(ctx, rule, ep, "")
	w = httptest.NewRecorder()
	a.proxy.ServeHTTP(w, httptest.NewRequest("GET", play.PlayURL, nil))
	if w.Code != 200 || strings.Count(w.Body.String(), hls.PathPrefix) != 2 {
		t.Fatal(w.Code, w.Body.String())
	}
	part := strings.Split(w.Body.String(), "\n")[3]
	w = httptest.NewRecorder()
	a.proxy.ServeHTTP(w, httptest.NewRequest("GET", part, nil))
	if w.Body.String() != "PART" {
		t.Fatal("相对地址解析失败", w.Body.String())
	}
	fetch := func(ctx context.Context, raw, rng string) (*http.Response, error) {
		return a.Fetch(ctx, target, raw, rng)
	}
	size, err := dl.Measure(ctx, fetch, target.URL, kind, false, 0)
	if err != nil || size.Bytes != 4 || size.Seconds != 4 {
		t.Fatal(size, err)
	}
	out := filepath.Join(dir, "result.mp4")
	err = dl.Episode(ctx, dl.Options{Fetch: fetch, URL: target.URL, Kind: kind, WorkDir: filepath.Join(dir, "work"), Out: out})
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(out)
	if err != nil || string(data) != "....ftypINITPART" || replay.Load() != 0 {
		t.Fatal("下载结果或请求次数异常", string(data), err, replay.Load())
	}
}
