package dl

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"media-server/internal/anime/hls"
)

// Fetcher 取一个地址（自动带上该站要的 Referer/UA/Cookie，并挡掉内网地址）。rng 为空表示取整个。
type Fetcher func(ctx context.Context, rawURL, rng string) (*http.Response, error)

// Progress 一集的下载进度
type Progress struct {
	MergeWait       bool  // 下完了，排队等着拼（同一时间只拼一集）
	Merging         bool  // 下完了，正在拼成 mp4
	MergeDone       int64 // 拼接已读取的分段字节
	MergeTotal      int64 // 分段总字节
	MergeFinalizing bool  // 正在写 MP4 索引并落盘
	Done            int   // 已下好的分段数（整文件下载时：已下字节）
	Total           int   // 分段总数（整文件下载时：总字节，0 表示不知道）
	Bytes           int64 // 已下载的字节数
}

// Options 一集的下载参数
type Options struct {
	Fetch      Fetcher
	URL        string // 解析出来的视频地址（m3u8 或 mp4）
	Kind       string // 解析时判断的类型：hls / mp4（只是提示，以实际内容为准）
	AdBlock    bool   // 规则开了去广告：过滤 m3u8 里的广告段
	WorkDir    string // 这一集的临时目录（分段存这里，重下时已下好的分段不再下）
	Out        string // 下好的 mp4 写到这里
	Parallel   int    // 未开加速时同时下几段，默认 6
	OnProgress func(Progress)
	Accel      *Acceleration // 可空：普通下载；不空时 MP4 可分块，HLS 可动态增加通道
	// MergeSlot 拼接要排队时传一个容量为 1 的通道（几集同时下载、共用一个）：
	// 拼接主要在读写硬盘，盒子的移动硬盘两集同时拼反而更慢、整台盒子都会卡；nil 表示不排队
	MergeSlot chan struct{}
}

// mergeTurn 轮到自己拼接（排队时先报"等着拼"）；返回的函数用完要调，把位置让给下一集
func (opt Options) mergeTurn(ctx context.Context, p Progress) (func(), error) {
	if opt.MergeSlot == nil {
		return func() {}, nil
	}
	select {
	case opt.MergeSlot <- struct{}{}:
	default:
		p.MergeWait = true
		opt.OnProgress(p)
		select {
		case opt.MergeSlot <- struct{}{}:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return func() { <-opt.MergeSlot }, nil
}

const (
	maxPlaylistBytes = 2 << 20
	segTotalTimeout  = 10 * time.Minute // 单段兜底总上限，防极端情况下一直挂住
)

// segIdleTimeout 分段看门狗：这么久没有新字节才判卡死，慢的大分段允许下完（var 便于测试缩短）
var segIdleTimeout = 25 * time.Second

// retryDelays 每段最多试 3 次，失败后分别等 1、3 秒再试（和 Kazumi 的 1/3/9 秒同思路，最后一次失败就放弃）
var retryDelays = []time.Duration{time.Second, 3 * time.Second}

// Episode 下载并拼好一集，成功后 opt.Out 是一个完整的 mp4。
func Episode(ctx context.Context, opt Options) error {
	merge, err := Download(ctx, opt)
	if err != nil || merge == nil {
		return err
	}
	return merge()
}

// Download 只负责把一集下载齐，返回随后要做的拼接；整文件 MP4 不需要拼接，返回 nil。
// 多集同时下载时，调用方可以把拼接交给另一个队列，下载工位就能直接领下一集。
func Download(ctx context.Context, opt Options) (func() error, error) {
	if opt.Parallel <= 0 {
		opt.Parallel = 6
	}
	if opt.OnProgress == nil {
		opt.OnProgress = func(Progress) {}
	}
	if err := os.MkdirAll(opt.WorkDir, 0o755); err != nil {
		return nil, err
	}
	if opt.Kind == "mp4" {
		if opt.Accel != nil {
			return directRanged(ctx, opt, opt.URL)
		}
		return direct(ctx, opt, opt.URL)
	}
	body, err := fetchPlaylist(ctx, opt.Fetch, opt.URL)
	if errors.Is(err, errNotM3U8) {
		// 解析时以为是 m3u8，实际是整个视频文件：退回整文件下载（Kazumi 也是这样）
		if opt.Accel != nil {
			return directRanged(ctx, opt, opt.URL)
		}
		return direct(ctx, opt, opt.URL)
	}
	if err != nil {
		return nil, err
	}
	return hlsDownload(ctx, opt, body)
}

var errNotM3U8 = errors.New("不是 m3u8")

// fetchPlaylist 取 m3u8 文本；内容不是 m3u8（或大得不像清单）就返回 errNotM3U8
func fetchPlaylist(ctx context.Context, fetch Fetcher, u string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	resp, err := fetch(cctx, u, "")
	if err != nil {
		return "", fmt.Errorf("取播放清单失败：%w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return "", fmt.Errorf("取播放清单失败（HTTP %d）", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxPlaylistBytes+1))
	if err != nil {
		return "", fmt.Errorf("取播放清单失败：%w", err)
	}
	if len(b) > maxPlaylistBytes || !hls.IsM3U8(b) {
		return "", errNotM3U8
	}
	return string(b), nil
}

func hlsDownload(ctx context.Context, opt Options, body string) (func() error, error) {
	base, err := url.Parse(opt.URL)
	if err != nil {
		return nil, err
	}
	if isMaster(body) {
		sub, err := bestVariant(body, base)
		if err != nil {
			return nil, err
		}
		if body, err = fetchPlaylist(ctx, opt.Fetch, sub); err != nil {
			return nil, err
		}
		base, _ = url.Parse(sub)
	}
	segs, err := playableSegments(ctx, opt.Fetch, body, base, opt.AdBlock)
	if err != nil {
		return nil, err
	}
	if len(segs) == 0 {
		return nil, errors.New("播放清单里没有可下载的视频分段")
	}

	keys, err := fetchKeys(ctx, opt.Fetch, segs)
	if err != nil {
		return nil, err
	}
	fmp4 := segs[0].Map != ""
	paths := make([]string, len(segs))
	for i := range segs {
		paths[i] = filepath.Join(opt.WorkDir, fmt.Sprintf("seg_%05d", i))
	}

	// 已下好的分段不再下（Kazumi 的断点续下思路）
	var done atomic.Int64
	var bytesDone atomic.Int64
	var todo []int
	for i, p := range paths {
		if st, err := os.Stat(p); err == nil && st.Size() > 0 {
			done.Add(1)
			bytesDone.Add(st.Size())
		} else {
			todo = append(todo, i)
		}
	}
	report := func() {
		opt.OnProgress(Progress{Done: int(done.Load()), Total: len(segs), Bytes: bytesDone.Load()})
	}
	report()

	accel := opt.Accel
	if accel == nil {
		accel = &Acceleration{NormalParallel: opt.Parallel}
	} else {
		accel.NormalParallel = opt.Parallel
		accel.BoxParallel = 16
		accel.PhoneParallel = 3
		accel.MaxParallel = 32
		accel.support(true)
	}
	err = runDynamic(ctx, accel, todo, opt.Fetch, func(cctx context.Context, i int, fetch Fetcher) error {
		n, err := fetchSegment(cctx, fetch, segs[i], keys, paths[i], !fmp4)
		if err != nil {
			return fmt.Errorf("第 %d 段下载失败：%w", i+1, err)
		}
		done.Add(1)
		bytesDone.Add(n)
		report()
		return nil
	})
	if err != nil {
		return nil, err
	}

	p := Progress{Done: len(segs), Total: len(segs), Bytes: bytesDone.Load()}
	return func() error {
		release, err := opt.mergeTurn(ctx, p)
		if err != nil {
			return err
		}
		defer release()
		p.Merging = true
		opt.OnProgress(p)
		if fmp4 {
			return concatFMP4(ctx, opt, segs[0].Map, paths, mergeReporter(opt, p))
		}
		return remuxTS(paths, opt.Out, mergeReporter(opt, p))
	}, nil
}

// 播放、下载和估算对每层清单使用同一过滤规则。先过滤再展开子清单，避免用父层地址筛掉子层分片。
// 依赖原始序号解密或字节偏移的清单由 FilterAds 原样保留。
func playableSegments(ctx context.Context, fetch Fetcher, body string, base *url.URL, adBlock bool) ([]Segment, error) {
	parse := func(text string, u *url.URL) ([]Segment, error) {
		if adBlock {
			text = string(hls.FilterAds([]byte(text)))
		}
		return parseMedia(text, u)
	}
	segs, err := parse(body, base)
	if err != nil {
		return nil, err
	}
	var out []Segment
	for _, s := range segs {
		u, err := url.Parse(s.URI)
		if err != nil || !strings.HasSuffix(strings.ToLower(path.Ext(u.Path)), ".m3u8") {
			out = append(out, s)
			continue
		}
		body, err := fetchPlaylist(ctx, fetch, s.URI)
		if err != nil {
			return nil, err
		}
		inner, err := parse(body, u)
		if err != nil {
			return nil, err
		}
		out = append(out, inner...)
	}
	return out, nil
}

// fetchKeys 把用到的密钥都先下好（一般整集就一个）
func fetchKeys(ctx context.Context, fetch Fetcher, segs []Segment) (map[string][]byte, error) {
	keys := map[string][]byte{}
	for _, s := range segs {
		if s.Key == nil || keys[s.Key.URI] != nil {
			continue
		}
		b, err := fetchAll(ctx, fetch, s.Key.URI, 4096)
		if err != nil {
			return nil, fmt.Errorf("取解密密钥失败：%w", err)
		}
		if len(b) != 16 {
			return nil, errors.New("解密密钥格式不对")
		}
		keys[s.Key.URI] = b
	}
	return keys, nil
}

// fetchSegment 下一段（失败按 retryDelays 重试），解密、去伪装头后写到 dst，返回写入的字节数
func fetchSegment(ctx context.Context, fetch Fetcher, s Segment, keys map[string][]byte, dst string, ts bool) (int64, error) {
	var lastErr error
	for attempt := 0; ; attempt++ {
		var n int64
		var err error
		if s.Key == nil {
			n, err = streamSegment(ctx, fetch, s.URI, dst, ts)
		} else {
			var b []byte
			if b, err = fetchAll(ctx, fetch, s.URI, maxSegBytes); err == nil {
				b, err = decryptAES128(b, keys[s.Key.URI], s.Key.IV, s.Seq)
			}
			if err == nil && ts {
				b = stripToTS(b)
			}
			if err == nil {
				n, err = int64(len(b)), writeAtomic(dst, b)
			}
		}
		if err == nil {
			return n, nil
		}
		lastErr = err
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		if attempt >= len(retryDelays) {
			return 0, lastErr
		}
		select {
		case <-time.After(retryDelays[attempt]):
		case <-ctx.Done():
			return 0, ctx.Err()
		}
	}
}

const maxSegBytes = 64 << 20

// idleReader 每次从底层读到新字节就重置看门狗；连接活着但长时间不出数据时由看门狗取消请求
type idleReader struct {
	r    io.Reader
	idle *time.Timer
	d    time.Duration
}

func (r *idleReader) Read(p []byte) (int, error) {
	n, err := r.r.Read(p)
	if n > 0 {
		r.idle.Reset(r.d)
	}
	return n, err
}

// contentRangeStart 从 "bytes 123-456/789" 取起始偏移，解析不出返回 -1
func contentRangeStart(cr string) int64 {
	s := strings.TrimSpace(cr)
	if !strings.HasPrefix(s, "bytes ") {
		return -1
	}
	rest := s[len("bytes "):]
	i := strings.IndexByte(rest, '-')
	if i <= 0 {
		return -1
	}
	n, err := strconv.ParseInt(rest[:i], 10, 64)
	if err != nil || n < 0 {
		return -1
	}
	return n
}

// streamSegment 下不加密分段：.tmp 保存原始远端字节（含可能的伪装头），中断重试时按已有大小用 Range 续传，
// 下完整后再去头原子发布到 dst。这样重试既不重复下载已落盘字节，也不会因去头偏移算错拼坏内容。
// 超时用空闲看门狗而非固定总时长：海外慢节点下一个几 MB 大分段可能要一两分钟，砍掉重下只会反复浪费流量。
func streamSegment(ctx context.Context, fetch Fetcher, u, dst string, ts bool) (int64, error) {
	tmp := dst + ".tmp"
	var have int64
	if st, err := os.Stat(tmp); err == nil {
		have = st.Size()
	}
	if have > maxSegBytes {
		os.Remove(tmp)
		have = 0
	}
	cctx, cancel := context.WithTimeout(ctx, segTotalTimeout)
	defer cancel()
	idle := time.AfterFunc(segIdleTimeout, cancel)
	defer idle.Stop()

	var (
		resp *http.Response
		flag int
	)
	// 续传响应起点无法确认或服务端报 416 时，当次内部立刻清掉残片补发一次无 Range 全量请求自我纠偏，
	// 不白等退避也不消耗外层重试次数；连续两次不规范才交外层 fetchSegment 重试。
	for round := 0; ; round++ {
		rng := ""
		if have > 0 {
			rng = fmt.Sprintf("bytes=%d-", have)
		}
		var err error
		resp, err = fetch(cctx, u, rng)
		if err != nil {
			return 0, err
		}
		okMode := true
		switch resp.StatusCode {
		case http.StatusOK:
			// 服务端忽略 Range 返回全量：从头覆盖写，不能往旧内容后面追加
			have = 0
			flag = os.O_CREATE | os.O_WRONLY | os.O_TRUNC
		case http.StatusPartialContent:
			start := contentRangeStart(resp.Header.Get("Content-Range"))
			switch {
			case rng != "" && start == have:
				flag = os.O_CREATE | os.O_WRONLY | os.O_APPEND
			case start == 0 || (rng == "" && start < 0):
				// 内容从 0 开始（或未请求 Range 且未给 Content-Range）：覆盖写不会拼错
				have = 0
				flag = os.O_CREATE | os.O_WRONLY | os.O_TRUNC
			default:
				okMode = false
			}
		case http.StatusRequestedRangeNotSatisfiable:
			// 上次恰好下满 100% 才断线时，续传起点等于总长会收到 416；服务端给了总长且与本地一致就直接落盘，别删了重下
			cr := resp.Header.Get("Content-Range")
			if have > 0 && strings.Contains(cr, "*/") && rangeTotal(cr) == have {
				resp.Body.Close()
				return finalizeSegment(tmp, dst, ts, have)
			}
			okMode = false
		default:
			resp.Body.Close()
			return 0, fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		if okMode {
			break
		}
		resp.Body.Close()
		if round >= 1 {
			return 0, errors.New("分段续传起点无法确认")
		}
		os.Remove(tmp)
		have = 0
	}
	defer resp.Body.Close()

	f, err := os.OpenFile(tmp, flag, 0o644)
	if err != nil {
		return 0, err
	}
	ir := &idleReader{r: resp.Body, idle: idle, d: segIdleTimeout}
	buf := make([]byte, 64<<10)
	total := have
	var readErr error
	for total <= maxSegBytes {
		n, rerr := ir.Read(buf)
		if n > 0 {
			wn, werr := f.Write(buf[:n])
			total += int64(wn)
			if werr != nil {
				readErr = werr
				break
			}
			if wn != n {
				readErr = io.ErrShortWrite
				break
			}
		}
		if rerr != nil {
			if rerr != io.EOF {
				readErr = rerr
			}
			break
		}
	}
	cerr := f.Close()
	switch {
	case readErr != nil:
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		return 0, readErr // 保留 .tmp 已落盘字节，下一轮重试从这里续传
	case total > maxSegBytes:
		return 0, errors.New("内容大得不正常")
	case total == 0:
		return 0, errors.New("内容是空的")
	case cerr != nil:
		return 0, cerr
	}
	return finalizeSegment(tmp, dst, ts, total)
}

// finalizeSegment 把下完整的原始 .tmp 去伪装头后原子发布到 dst（句柄先关闭再改名/删除，兼容 Windows 文件锁）
func finalizeSegment(tmp, dst string, ts bool, total int64) (int64, error) {
	if !ts {
		return total, os.Rename(tmp, dst)
	}
	tf, err := os.Open(tmp)
	if err != nil {
		return 0, err
	}
	head := make([]byte, 64<<10)
	hn, err := io.ReadFull(tf, head)
	if err != nil && err != io.ErrUnexpectedEOF && err != io.EOF {
		tf.Close()
		return 0, err
	}
	skip := int64(hn - len(stripToTS(head[:hn])))
	if skip == 0 {
		tf.Close()
		if err := os.Rename(tmp, dst); err != nil {
			return 0, err
		}
		return total, nil
	}
	clean := dst + ".clean"
	out, err := os.Create(clean)
	if err != nil {
		tf.Close()
		return 0, err
	}
	if _, err = tf.Seek(skip, io.SeekStart); err == nil {
		_, err = io.Copy(out, tf)
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if cerr := tf.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(clean, dst)
	}
	if err != nil {
		os.Remove(clean)
		return 0, err
	}
	if err := os.Remove(tmp); err != nil {
		return 0, err
	}
	return total - skip, nil
}

// fetchAll 取整个内容（空闲看门狗限时、最多 limit 字节），用于密钥和需整体解密的加密分段
func fetchAll(ctx context.Context, fetch Fetcher, u string, limit int64) ([]byte, error) {
	cctx, cancel := context.WithTimeout(ctx, segTotalTimeout)
	defer cancel()
	idle := time.AfterFunc(segIdleTimeout, cancel)
	defer idle.Stop()
	resp, err := fetch(cctx, u, "")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	ir := &idleReader{r: resp.Body, idle: idle, d: segIdleTimeout}
	var b []byte
	if cl := resp.ContentLength; cl > 0 && cl <= limit {
		// 知道多大就一次分配好（io.ReadAll 边读边翻倍扩容，大分段会多占一倍内存）
		b = make([]byte, cl)
		_, err = io.ReadFull(ir, b)
	} else {
		b, err = io.ReadAll(io.LimitReader(ir, limit+1))
	}
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, errors.New("内容大得不正常")
	}
	if len(b) == 0 {
		return nil, errors.New("内容是空的")
	}
	return b, nil
}

// writeAtomic 先写临时文件再改名：下到一半断了不会留下"看着下好了其实是半截"的分段
func writeAtomic(dst string, b []byte) error {
	tmp := dst + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
}

// concatFMP4 fMP4 分段：初始化段 + 各分段直接首尾相接就是一个能播的 mp4，不用重新封装
func concatFMP4(ctx context.Context, opt Options, mapURI string, paths []string, report func(MergeProgress)) error {
	init, err := fetchAll(ctx, opt.Fetch, mapURI, 16<<20)
	if err != nil {
		return fmt.Errorf("取视频头失败：%w", err)
	}
	f, err := os.Create(opt.Out)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(init); err != nil {
		return err
	}
	r := &filesReader{paths: paths}
	defer r.Close()
	total := mergeBytes(paths)
	pr := &mergeProgressReader{r: r, total: total, report: report}
	if _, err := io.CopyBuffer(f, pr, make([]byte, 1<<20)); err != nil {
		return err
	}
	reportMerge(report, MergeProgress{Done: total, Total: total, Finalizing: true})
	return f.Sync()
}

// direct 整个视频文件下载：支持断点续下（.part 已有的部分用 Range 接着下），一分钟没有新数据算卡住。
// 如果实际是整个 TS，下载齐后返回拼接函数；MP4 不需要拼接，返回 nil。
func direct(ctx context.Context, opt Options, u string) (func() error, error) {
	part := opt.Out + ".part"
	var have int64
	if st, err := os.Stat(part); err == nil {
		have = st.Size()
	}
	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	rng := ""
	if have > 0 {
		rng = fmt.Sprintf("bytes=%d-", have)
	}
	resp, err := opt.Fetch(cctx, u, rng)
	if err != nil {
		return nil, fmt.Errorf("下载失败：%w", err)
	}
	defer resp.Body.Close()
	flag := os.O_CREATE | os.O_WRONLY
	switch resp.StatusCode {
	case http.StatusPartialContent:
		flag |= os.O_APPEND
	case http.StatusOK:
		have = 0 // 站点不支持续传，从头下
		flag |= os.O_TRUNC
	case http.StatusRequestedRangeNotSatisfiable:
		os.Remove(part) // 已下的比文件还大，删了重下（Kazumi 遇到 416 也是这样）
		return direct(ctx, opt, u)
	default:
		return nil, fmt.Errorf("下载失败（HTTP %d）", resp.StatusCode)
	}
	if ct := strings.ToLower(resp.Header.Get("Content-Type")); strings.Contains(ct, "text/html") {
		return nil, errors.New("拿到的是网页不是视频")
	}
	total := have + resp.ContentLength
	if resp.ContentLength < 0 {
		total = 0
	}
	f, err := os.OpenFile(part, flag, 0o644)
	if err != nil {
		return nil, err
	}
	// 看门狗：一分钟没有新数据就断开
	idle := time.AfterFunc(time.Minute, cancel)
	defer idle.Stop()
	buf := make([]byte, 256<<10)
	got := have
	lastReport := time.Time{}
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			idle.Reset(time.Minute)
			// 不支持分段时不经过 runDynamic，也要按实际接收量统计普通下载速度。
			opt.Accel.traffic(Channel{ID: "box"}, false, int64(n))
			if _, err := f.Write(buf[:n]); err != nil {
				f.Close()
				return nil, err
			}
			got += int64(n)
			if time.Since(lastReport) > 500*time.Millisecond {
				lastReport = time.Now()
				opt.OnProgress(Progress{Done: int(got >> 20), Total: int(total >> 20), Bytes: got})
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			f.Close()
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, fmt.Errorf("下载中断：%w", rerr)
		}
	}
	if err := f.Close(); err != nil {
		return nil, err
	}
	if total > 0 && got < total {
		return nil, errors.New("下载不完整")
	}
	switch videoKind(part) {
	case "mp4":
		if err := os.Rename(part, opt.Out); err != nil {
			return nil, err
		}
		return nil, nil
	case "ts":
		// 整个文件其实是 TS：也拼成 mp4，浏览器和手机才放得了
		return func() error {
			p := Progress{Done: int(got >> 20), Total: int(got >> 20), Bytes: got}
			release, err := opt.mergeTurn(ctx, p)
			if err != nil {
				return err
			}
			defer release()
			p.Merging = true
			opt.OnProgress(p)
			if err := remuxTS([]string{part}, opt.Out, mergeReporter(opt, p)); err != nil {
				return err
			}
			return os.Remove(part)
		}, nil
	case "flv":
		return nil, errors.New("这个站给的是 flv 格式的视频，浏览器和手机都放不了，暂时不支持下载")
	default:
		return nil, errors.New("下载下来的不是视频文件")
	}
}

// videoKind 看文件开头判断容器格式：mp4 / ts / flv，都不像就返回空（多半是报错网页）
func videoKind(p string) string {
	f, err := os.Open(p)
	if err != nil {
		return ""
	}
	defer f.Close()
	head := make([]byte, 16)
	n, _ := io.ReadFull(f, head)
	head = head[:n]
	switch {
	case n >= 8 && bytes.Equal(head[4:8], []byte("ftyp")):
		return "mp4"
	case n > 0 && head[0] == 0x47:
		return "ts"
	case bytes.HasPrefix(head, []byte("FLV")):
		return "flv"
	}
	return ""
}
