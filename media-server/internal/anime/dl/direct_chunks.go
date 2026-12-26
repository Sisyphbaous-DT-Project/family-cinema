package dl

import (
	"context"
	"os"
	"sync"
	"time"
)

const directChunkSize = 8 << 20

// 每块只有一个写入者。拆分只改未写入区间 [next, end)，不在等待网络时持锁。
type directChunk struct {
	mu               sync.Mutex
	start, next, end int64
	since            time.Time
	offer            *directTail // 原连接继续写，等帮忙的通道拿到数据
	take             *directTail // 刚领到尾段，尚未开始写
}

// 一次交接由两端共享。原连接先到达分界点时，只取消这次试取。
type directTail struct {
	src    *directChunk
	cut    int64
	ctx    context.Context
	cancel context.CancelFunc
}

func (c *directChunk) bounds() (int64, int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.next, c.end
}

func (c *directChunk) write(f *os.File, data []byte) (int, bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// 发请求时的终点可能已经分给了别人，按当前边界截断，不能多写或重复累计。
	data = data[:min(int64(len(data)), c.end-c.next)]
	n, err := f.WriteAt(data, c.next)
	c.next += int64(n)
	if t := c.offer; t != nil && c.next >= t.cut {
		c.offer = nil
		t.cancel()
	}
	return n, c.next == c.end, err
}

// 只让已跑完一块的快通道帮忙。两半各留至少 512 KiB，避免为零星数据反复建连。
func splitDirectTail(ctx context.Context, chunks []directChunk, free int) bool {
	const minPart = 512 << 10
	dst := &chunks[free]
	now := time.Now()
	elapsed := now.Sub(dst.since)
	if elapsed <= 0 || dst.end == dst.start {
		return false
	}
	speed := float64(dst.end-dst.start) / elapsed.Seconds()
	var src *directChunk
	var largest int64
	for i := range chunks {
		c := &chunks[i]
		c.mu.Lock()
		left := c.end - c.next
		if left >= 2*minPart && left > largest && c.offer == nil && c.take == nil && !c.since.IsZero() &&
			float64(c.next-c.start) < speed*now.Sub(c.since).Seconds() {
			src, largest = c, left
		}
		c.mu.Unlock()
	}
	if src == nil {
		return false
	}
	src.mu.Lock()
	defer src.mu.Unlock()
	if src.end-src.next < 2*minPart {
		return false
	}
	cut := src.next + (src.end-src.next)/2
	probe, cancel := context.WithCancel(ctx)
	src.offer = &directTail{src: src, cut: cut, ctx: probe, cancel: cancel}
	// free 的上一次写入已结束，下一次写入尚未启动。原请求的终点先不变。
	dst.start, dst.next, dst.end, dst.since = cut, cut, src.end, time.Time{}
	dst.take = src.offer
	return true
}

// 收到首批有效数据才缩短原区间。请求失败或原连接先到时，撤回试取，不消耗重试次数。
func (c *directChunk) settleTail(received bool) bool {
	t := c.take
	src := t.src
	src.mu.Lock()
	claimed := received && src.offer == t
	if src.offer == t {
		src.offer = nil
		if claimed {
			src.end = t.cut
		}
	}
	src.mu.Unlock()

	c.mu.Lock()
	c.take = nil
	if !claimed {
		c.start, c.next, c.end = 0, 0, 0
	}
	c.mu.Unlock()
	return claimed
}
