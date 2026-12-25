package dl

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	mpeg2 "github.com/yapingcat/gomedia/go-mpeg2"
)

// 慢分片下到一半连接断开：.tmp 保留已落盘字节，下一次重试用 Range 从断点续传，去伪装头后内容完全一致
func TestStreamSegmentResumesFromPartialTmp(t *testing.T) {
	tsData := make([]byte, 1000*188)
	for i := 0; i < 1000; i++ {
		tsData[i*188] = 0x47
		for j := 1; j < 188; j++ {
			tsData[i*188+j] = byte(i + j)
		}
	}
	fakeHead := []byte("\x89PNG\r\n\x1a\nfake-header!")
	raw := append(append([]byte{}, fakeHead...), tsData...)
	cut := len(fakeHead) + 90000

	var mu sync.Mutex
	var ranges []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		ranges = append(ranges, r.Header.Get("Range"))
		n := len(ranges)
		mu.Unlock()
		if n == 1 {
			hj, ok := w.(http.Hijacker)
			if !ok {
				t.Fatal("测试服务器不支持 Hijack")
			}
			conn, buf, err := hj.Hijack()
			if err != nil {
				return
			}
			fmt.Fprintf(buf, "HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: %d\r\n\r\n", len(raw))
			buf.Write(raw[:cut])
			buf.Flush()
			conn.Close()
			return
		}
		http.ServeContent(w, r, "seg.ts", time.Time{}, bytes.NewReader(raw))
	}))
	defer srv.Close()

	dst := filepath.Join(t.TempDir(), "seg_00001")
	if _, err := streamSegment(context.Background(), httpFetch(srv), srv.URL+"/seg.ts", dst, true); err == nil {
		t.Fatal("第一次连接被掐断应返回错误")
	}
	st, err := os.Stat(dst + ".tmp")
	if err != nil || st.Size() == 0 || st.Size() >= int64(len(raw)) {
		t.Fatalf("中断后应保留半截 .tmp 供续传: size=%v err=%v", st, err)
	}
	haveBefore := st.Size()

	n, err := streamSegment(context.Background(), httpFetch(srv), srv.URL+"/seg.ts", dst, true)
	if err != nil {
		t.Fatalf("续传失败: %v", err)
	}
	got, err := os.ReadFile(dst)
	if err != nil || !bytes.Equal(got, tsData) {
		t.Fatalf("续传后去头内容不对: len=%d want=%d err=%v", len(got), len(tsData), err)
	}
	if n != int64(len(tsData)) {
		t.Errorf("返回字节数应为去头后大小 %d，实际 %d", len(tsData), n)
	}
	mu.Lock()
	gotRanges := append([]string(nil), ranges...)
	mu.Unlock()
	wantRange := "bytes=" + strconv.FormatInt(haveBefore, 10) + "-"
	if len(gotRanges) != 2 || gotRanges[0] != "" || gotRanges[1] != wantRange {
		t.Errorf("第二次请求应带断点 Range %q: %v", wantRange, gotRanges)
	}
	for _, suffix := range []string{".tmp", ".clean"} {
		if _, err := os.Stat(dst + suffix); !os.IsNotExist(err) {
			t.Errorf("完成后不应残留 %s: %v", suffix, err)
		}
	}
}

// 本地已有半截 .tmp，但服务端忽略 Range 返回 200 全量：必须覆盖重写而不是追加，防止拼出脏数据
func TestStreamSegmentOverwritesWhenRangeIgnored(t *testing.T) {
	payload := []byte("....ftypisom-valid-video-payload")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(payload)
	}))
	defer srv.Close()
	dst := filepath.Join(t.TempDir(), "seg_00002")
	if err := os.WriteFile(dst+".tmp", bytes.Repeat([]byte("X"), 500), 0o644); err != nil {
		t.Fatal(err)
	}
	n, err := streamSegment(context.Background(), httpFetch(srv), srv.URL+"/s", dst, false)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(dst)
	if !bytes.Equal(got, payload) || n != int64(len(payload)) {
		t.Fatalf("服务端回 200 全量时应截断重写: got=%q n=%d", got, n)
	}
}

func TestStreamSegmentIdleWatchdog(t *testing.T) {
	old := segIdleTimeout
	defer func() { segIdleTimeout = old }()

	t.Run("持续出数据的慢分段不被误杀", func(t *testing.T) {
		segIdleTimeout = 250 * time.Millisecond
		chunk := bytes.Repeat([]byte("ab"), 3*1024)
		want := bytes.Repeat(chunk, 10)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", strconv.Itoa(len(want)))
			w.WriteHeader(http.StatusOK)
			fl := w.(http.Flusher)
			fl.Flush()
			for i := 0; i < 10; i++ {
				w.Write(chunk)
				fl.Flush()
				time.Sleep(60 * time.Millisecond)
			}
		}))
		defer srv.Close()
		dst := filepath.Join(t.TempDir(), "seg")
		if _, err := streamSegment(context.Background(), httpFetch(srv), srv.URL+"/s", dst, false); err != nil {
			t.Fatalf("间隔 60ms 持续出流（总耗时约 600ms > 250ms 看门狗）不应被判超时: %v", err)
		}
		got, _ := os.ReadFile(dst)
		if !bytes.Equal(got, want) {
			t.Fatal("慢速分段内容不完整")
		}
	})

	t.Run("挂死不出字节由看门狗断开", func(t *testing.T) {
		segIdleTimeout = 200 * time.Millisecond
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", "100000")
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		}))
		defer srv.Close()
		start := time.Now()
		_, err := streamSegment(context.Background(), httpFetch(srv), srv.URL+"/s", filepath.Join(t.TempDir(), "seg"), false)
		if err == nil {
			t.Fatal("挂死连接应超时报错")
		}
		if dt := time.Since(start); dt > 3*time.Second {
			t.Fatalf("看门狗没有及时断开挂死连接: %v", dt)
		}
	})
}

func TestHLSChannelsBoxFirstAndNormalParallel(t *testing.T) {
	fakeFetch := func(context.Context, string, string) (*http.Response, error) { return nil, nil }
	channels := func() []Channel {
		return []Channel{
			{ID: "box", Fetch: fakeFetch},
			{ID: "p1", Phone: true, Fetch: fakeFetch},
			{ID: "p2", Phone: true, Fetch: fakeFetch},
			{ID: "p3", Phone: true, Fetch: fakeFetch},
		}
	}
	a := &Acceleration{
		Enabled: func() bool { return true }, Channels: channels,
		NormalParallel: 6, BoxParallel: 16, PhoneParallel: 2, MaxParallel: 24,
	}
	got := a.channels()
	if len(got) != 22 {
		t.Fatalf("3 台手机时 HLS 工人数应为 16+6=22，实际 %d", len(got))
	}
	for i, ch := range got {
		if i < 16 && ch.Phone {
			t.Fatalf("前 16 个应为盒子直连工人，第 %d 个是手机", i)
		}
		if i >= 16 && !ch.Phone {
			t.Fatalf("16 之后应为手机补位工人，第 %d 个是盒子", i)
		}
	}

	a.Enabled = func() bool { return false }
	normal := a.channels()
	if len(normal) != 6 {
		t.Fatalf("未开加速时普通并发应为 NormalParallel=6，实际 %d", len(normal))
	}
	for _, ch := range normal {
		if ch.Phone {
			t.Fatal("未开加速不应包含手机通道")
		}
	}
}

func TestRunDynamicContendedSlotsNoDeadlock(t *testing.T) {
	slots := make(chan struct{}, 8)
	var active, maxActive atomic.Int64
	work := func(context.Context, int, Fetcher) error {
		n := active.Add(1)
		for old := maxActive.Load(); n > old && !maxActive.CompareAndSwap(old, n); old = maxActive.Load() {
		}
		time.Sleep(2 * time.Millisecond)
		active.Add(-1)
		return nil
	}
	items := make([]int, 80)
	for i := range items {
		items[i] = i
	}
	newAccel := func() *Acceleration {
		return &Acceleration{
			Enabled: func() bool { return true }, Slots: slots,
			NormalParallel: 6, BoxParallel: 16, PhoneParallel: 2, MaxParallel: 24,
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	done := make(chan error, 2)
	go func() { done <- runDynamic(ctx, newAccel(), items, nil, work) }()
	go func() { done <- runDynamic(ctx, newAccel(), items, nil, work) }()
	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if maxActive.Load() > 8 {
		t.Fatalf("共享槽位上限被突破: %d", maxActive.Load())
	}
}

// 端到端压测：多路并发下每个分段首次都断流到半截，部分分段带伪装头，靠 Range 续传拼回逐字节一致的分段并产出 MP4
func TestEpisodeFlakySegmentsResumeEndToEnd(t *testing.T) {
	tsSeg := makeTS(t, mpeg2.TS_STREAM_H264)
	fakePrefix := []byte("\x89PNG\r\n\x1a\nfake-seg-prefix-")

	var mu sync.Mutex
	hits := map[string]int{}
	var b strings.Builder
	b.WriteString("#EXTM3U\n")
	for i := 0; i < 12; i++ {
		b.WriteString(fmt.Sprintf("#EXTINF:2,\ns%d.ts\n", i))
	}
	b.WriteString("#EXT-X-ENDLIST\n")
	playlist := b.String()

	rawSegs := make([][]byte, 12)
	wantPlain := make([][]byte, 12)
	for i := 0; i < 12; i++ {
		plain := tsSeg
		if i%2 == 0 {
			rawSegs[i] = append(append([]byte{}, fakePrefix...), tsSeg...)
		} else {
			rawSegs[i] = tsSeg
		}
		wantPlain[i] = plain
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/p.m3u8", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, playlist) })
	for i := 0; i < 12; i++ {
		i := i
		mux.HandleFunc(fmt.Sprintf("/s%d.ts", i), func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			hits[fmt.Sprintf("/s%d.ts", i)]++
			n := hits[fmt.Sprintf("/s%d.ts", i)]
			mu.Unlock()
			raw := rawSegs[i]
			if n == 1 {
				// 第一次请求只发 40% 就掐断连接，制造非 EOF 中断
				cut := len(raw) * 2 / 5
				hj := w.(http.Hijacker)
				conn, buf, err := hj.Hijack()
				if err != nil {
					return
				}
				fmt.Fprintf(buf, "HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nContent-Length: %d\r\n\r\n", len(raw))
				buf.Write(raw[:cut])
				buf.Flush()
				conn.Close()
				return
			}
			http.ServeContent(w, r, "seg.ts", time.Time{}, bytes.NewReader(raw))
		})
	}
	srv := httptest.NewServer(mux)
	defer srv.Close()

	dir := t.TempDir()
	work := filepath.Join(dir, "w")
	out := filepath.Join(dir, "out.mp4")
	merge, err := Download(context.Background(), Options{
		Fetch: httpFetch(srv), URL: srv.URL + "/p.m3u8", Kind: "hls",
		WorkDir: work, Out: out, Parallel: 6,
		Accel: &Acceleration{Enabled: func() bool { return true }, Channels: func() []Channel {
			return []Channel{{ID: "box"}}
		}},
	})
	if err != nil || merge == nil {
		t.Fatalf("下载应成功并返回拼接任务: merge=%v err=%v", merge != nil, err)
	}
	for i := 0; i < 12; i++ {
		p := filepath.Join(work, fmt.Sprintf("seg_%05d", i))
		got, err := os.ReadFile(p)
		if err != nil || sha256.Sum256(got) != sha256.Sum256(wantPlain[i]) {
			t.Fatalf("第 %d 段续传后字节内容不一致 (len=%d want=%d err=%v)", i, len(got), len(wantPlain[i]), err)
		}
	}
	if err := merge(); err != nil {
		t.Fatalf("拼接失败: %v", err)
	}
	if videoKind(out) != "mp4" {
		t.Fatal("拼接产物不是 MP4")
	}
}

// 恰好下满 100% 才断线：续传撞 416 但服务端给了 Content-Range: bytes */<总长> 且与本地一致，应直接收尾落盘不重下
func TestStreamSegment416WithMatchingTotalFinalizes(t *testing.T) {
	ts := bytes.Repeat(append([]byte{0x47}, make([]byte, 187)...), 400)
	fake := append([]byte("\x89PNG\r\n\x1a\nfakeheader-------"), ts...)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Range") == "" {
			t.Error("已有完整 .tmp，应带 Range 续传请求")
		}
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", len(fake)))
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
	}))
	defer srv.Close()
	dst := filepath.Join(t.TempDir(), "seg")
	if err := os.WriteFile(dst+".tmp", fake, 0o644); err != nil {
		t.Fatal(err)
	}
	n, err := streamSegment(context.Background(), httpFetch(srv), srv.URL+"/s", dst, true)
	if err != nil || n != int64(len(ts)) {
		t.Fatalf("416 本地大小已匹配应直接完成: n=%d err=%v", n, err)
	}
	got, _ := os.ReadFile(dst)
	if !bytes.Equal(got, ts) {
		t.Fatal("落盘内容不对")
	}
	if _, err := os.Stat(dst + ".tmp"); !os.IsNotExist(err) {
		t.Fatal("不应残留 .tmp")
	}
}

// 简陋 CDN 续传回 206 但不带 Content-Range：放弃残片后用无 Range 请求重新拉，最终内容正确不卡死
func TestStreamSegment206WithoutContentRange(t *testing.T) {
	payload := []byte("....ftypisom-body-without-content-range")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Del("Content-Range")
		w.WriteHeader(http.StatusPartialContent)
		w.Write(payload)
	}))
	defer srv.Close()
	dst := filepath.Join(t.TempDir(), "seg")
	if err := os.WriteFile(dst+".tmp", []byte("partial-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	n, err := streamSegment(context.Background(), httpFetch(srv), srv.URL+"/s", dst, false)
	if err != nil {
		t.Fatalf("首次 206 无 Content-Range 后重试应能从头下成: %v", err)
	}
	got, _ := os.ReadFile(dst)
	if !bytes.Equal(got, payload) || n != int64(len(payload)) {
		t.Fatalf("内容不对: %q", got)
	}
}
