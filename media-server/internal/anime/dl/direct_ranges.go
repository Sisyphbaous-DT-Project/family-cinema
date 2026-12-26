package dl

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// directRanged 把完整视频切成若干 8MiB 小块。没开加速时只有盒子一个工人；
// 打开加速后，同一集的未完成小块会动态分给盒子和在线手机，不需要停掉原任务。
func directRanged(ctx context.Context, opt Options, u string) (func() error, error) {
	part := opt.Out + ".part"
	probeCtx, cancelProbe := context.WithTimeout(ctx, 30*time.Second)
	probe, err := opt.Fetch(probeCtx, u, "bytes=0-0")
	cancelProbe()
	if err != nil {
		opt.Accel.support(false)
		return direct(ctx, opt, u)
	}
	total := rangeTotal(probe.Header.Get("Content-Range"))
	etag := probe.Header.Get("ETag")
	html := strings.Contains(strings.ToLower(probe.Header.Get("Content-Type")), "text/html")
	probe.Body.Close()
	if probe.StatusCode != http.StatusPartialContent || total <= 0 || html {
		opt.Accel.support(false)
		return direct(ctx, opt, u)
	}
	opt.Accel.support(true)

	var have int64
	if st, statErr := os.Stat(part); statErr == nil {
		have = st.Size()
	}
	if have >= total {
		if have > total {
			if err := os.Truncate(part, 0); err != nil {
				return nil, err
			}
			have = 0
		} else {
			return finishDirect(ctx, opt, part, total)
		}
	}
	f, err := os.OpenFile(part, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if err := f.Truncate(total); err != nil {
		return nil, err
	}

	chunks := make([]directChunk, (total-have-1)/directChunkSize+1)
	items := make([]int, len(chunks))
	for i := range chunks {
		start := have + int64(i)*directChunkSize
		chunks[i] = directChunk{start: start, next: start, end: start + min(directChunkSize, total-start)}
		items[i] = i
	}
	var bytesDone atomic.Int64
	bytesDone.Store(have)
	var reportMu sync.Mutex
	report := func() {
		reportMu.Lock()
		defer reportMu.Unlock()
		n := bytesDone.Load()
		opt.OnProgress(Progress{Done: int(n >> 20), Total: int(total >> 20), Bytes: n})
	}
	report()

	readRange := func(ctx context.Context, c *directChunk, fetch Fetcher) error {
		start, end := c.bounds()
		if start >= end {
			return nil
		}
		if c.take != nil {
			ctx = c.take.ctx
		}
		actx, cancel := context.WithCancel(ctx)
		defer cancel()
		idle := time.AfterFunc(time.Minute, cancel)
		defer idle.Stop()
		resp, err := fetch(actx, u, fmt.Sprintf("bytes=%d-%d", start, end-1))
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if etag != "" && resp.Header.Get("ETag") != etag {
			return errors.New("分段文件的版本变了，为避免拼错，请重新下载这一集")
		}
		// 以发出请求时的范围校验响应，写盘时再按最新的交接边界截断。
		wantRange := fmt.Sprintf("bytes %d-%d/%d", start, end-1, total)
		if resp.StatusCode != http.StatusPartialContent || resp.ContentLength != end-start ||
			!strings.EqualFold(resp.Header.Get("Content-Range"), wantRange) {
			return fmt.Errorf("分段响应不对（HTTP %d）", resp.StatusCode)
		}

		lastReport := time.Now()
		buf := make([]byte, 256<<10)
		for {
			pos, limit := c.bounds()
			n, readErr := resp.Body.Read(buf[:min(int64(len(buf)), limit-pos)])
			if n > 0 {
				if c.take != nil && !c.settleTail(true) {
					return nil
				}
				idle.Reset(time.Minute)
				wn, complete, writeErr := c.write(f, buf[:n])
				bytesDone.Add(int64(wn))
				if writeErr != nil || complete {
					return writeErr
				}
				if time.Since(lastReport) > 500*time.Millisecond {
					lastReport = time.Now()
					report()
				}
			}
			if readErr == io.EOF {
				return errors.New("分段下载不完整")
			}
			if readErr != nil {
				return readErr
			}
		}
	}

	downloadChunk := func(cctx context.Context, index int, fetch Fetcher) error {
		c := &chunks[index]
		c.mu.Lock()
		c.since = time.Now()
		c.start = c.next
		c.mu.Unlock()
		if c.take != nil {
			defer c.take.cancel()
		}
		for attempt := 0; ; attempt++ {
			if err := cctx.Err(); err != nil {
				return err
			}
			err := readRange(cctx, c, fetch)
			if c.take != nil {
				// 尚未取得首批数据，原通道仍负责整段。接手后遇到断流才按正常流程续传。
				c.settleTail(false)
				return nil
			}
			report()
			if err == nil {
				return nil
			}
			if cctx.Err() != nil {
				return cctx.Err()
			}
			if attempt >= len(retryDelays) {
				return fmt.Errorf("第 %d 块下载失败：%w", index+1, err)
			}
			select {
			case <-time.After(retryDelays[attempt]):
			case <-cctx.Done():
				return cctx.Err()
			}
		}
	}
	split := func(ctx context.Context, free int) bool { return splitDirectTail(ctx, chunks, free) }
	if err := runDynamicWithTail(ctx, opt.Accel, items, opt.Fetch, downloadChunk, split); err != nil {
		// 预分配的空洞不能被下次续传当成已完成的数据。退出前所有写入者均已回收。
		prefix := total
		for i := range chunks {
			if c := &chunks[i]; c.next < c.end {
				prefix = min(prefix, c.next)
			}
		}
		return nil, errors.Join(err, f.Truncate(prefix))
	}
	if bytesDone.Load() != total {
		return nil, errors.New("分段下载不完整")
	}
	report()
	if err := f.Sync(); err != nil {
		return nil, err
	}
	if err := f.Close(); err != nil {
		return nil, err
	}
	return finishDirect(ctx, opt, part, total)
}

// rangeTotal 从 "bytes 0-0/362127172" 取完整文件大小。
func rangeTotal(contentRange string) int64 {
	i := strings.LastIndexByte(contentRange, '/')
	if i < 0 {
		return 0
	}
	n, _ := strconv.ParseInt(contentRange[i+1:], 10, 64)
	return n
}

func finishDirect(ctx context.Context, opt Options, part string, got int64) (func() error, error) {
	switch videoKind(part) {
	case "mp4":
		if err := os.Rename(part, opt.Out); err != nil {
			return nil, err
		}
		return nil, nil
	case "ts":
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
