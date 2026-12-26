package dl

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"
)

// Channel 一条下载通道：盒子直连，或某台手机代取。Fetch 不能改全局目标地址。
type Channel struct {
	ID    string
	Phone bool
	Fetch Fetcher
}

// Traffic 某条通道新收到的数据，用于区分普通速度和加速贡献。
type Traffic struct {
	Channel string
	Phone   bool
	Accel   bool
	Bytes   int64
}

// Acceleration 控制一集下载的并发。Enabled 可在下载过程中改变，下一拍就会增减工人。
type Acceleration struct {
	Enabled        func() bool
	Channels       func() []Channel
	NormalParallel int
	BoxParallel    int
	PhoneParallel  int
	MaxParallel    int
	Slots          chan struct{} // 可空；同一任务的两集共享，避免每集各自吃满 16 路
	OnTraffic      func(Traffic)
	OnStats        func(connections int)
	OnSupport      func(bool)
}

func (a *Acceleration) enabled() bool {
	return a != nil && a.Enabled != nil && a.Enabled()
}

func (a *Acceleration) traffic(c Channel, accel bool, n int64) {
	if a != nil && a.OnTraffic != nil && n > 0 {
		a.OnTraffic(Traffic{Channel: c.ID, Phone: c.Phone, Accel: accel, Bytes: n})
	}
}

func (a *Acceleration) support(ok bool) {
	if a != nil && a.OnSupport != nil {
		a.OnSupport(ok)
	}
}

const (
	maxBoxParallel   = 8
	maxPhoneParallel = 4
	maxAllParallel   = 16
)

type channelLimit struct {
	ch    Channel
	limit int
}

func (a *Acceleration) channels() []Channel {
	base := Channel{ID: "box"}
	if a != nil && a.Channels != nil {
		if cs := a.Channels(); len(cs) > 0 {
			base = cs[0]
		}
	}
	box, phone, total := 1, 0, 1
	if a == nil {
		box, total = 3, 3
	} else if a.NormalParallel > 0 {
		box, total = a.NormalParallel, a.NormalParallel
	}
	if a.enabled() {
		box, phone, total = maxBoxParallel, maxPhoneParallel, maxAllParallel
		if a.BoxParallel > 0 {
			box = a.BoxParallel
		}
		if a.PhoneParallel > 0 {
			phone = a.PhoneParallel
		}
		if a.MaxParallel > 0 {
			total = a.MaxParallel
		}
	}
	list := []channelLimit{{ch: base, limit: box}}
	if a.enabled() && a.Channels != nil {
		seen := map[string]bool{base.ID: true}
		for _, c := range a.Channels()[1:] {
			if c.ID == "" || seen[c.ID] || !c.Phone || c.Fetch == nil {
				continue
			}
			seen[c.ID] = true
			list = append(list, channelLimit{ch: c, limit: phone})
		}
	}
	var out []Channel
	if a != nil && a.enabled() && a.BoxParallel > 0 {
		// HLS 分段加速：盒子直连通道排前优先拿共享槽位，手机代取只在总槽位有富余时补位。
		// 盒子直连本身能通只是单流慢时，手机中转共用同一家庭出口，不该挤占盒子直连名额。
		for _, c := range list {
			for i := 0; i < c.limit && len(out) < total; i++ {
				out = append(out, c.ch)
			}
		}
		return out
	}
	// MP4 等默认模式：各通道轮流领工人，避免盒子的 8 个位置先把小块全领完、手机一直闲着。
	for round := 0; len(out) < total; round++ {
		added := false
		for _, c := range list {
			if round >= c.limit {
				continue
			}
			out = append(out, c.ch)
			added = true
			if len(out) >= total {
				break
			}
		}
		if !added {
			break
		}
	}
	return out
}

type countBody struct {
	rc    io.ReadCloser
	ch    Channel
	accel bool
	a     *Acceleration
}

func (b *countBody) Read(p []byte) (int, error) {
	n, err := b.rc.Read(p)
	b.a.traffic(b.ch, b.accel, int64(n))
	return n, err
}
func (b *countBody) Close() error { return b.rc.Close() }

func countedFetch(a *Acceleration, ch Channel, accel bool, fetch Fetcher) Fetcher {
	if a == nil || a.OnTraffic == nil {
		return fetch
	}
	return func(ctx context.Context, rawURL, rng string) (*http.Response, error) {
		resp, err := fetch(ctx, rawURL, rng)
		if err != nil {
			return nil, err
		}
		if resp == nil || resp.Body == nil {
			return nil, fmt.Errorf("下载通道返回了空响应")
		}
		resp.Body = &countBody{rc: resp.Body, ch: ch, accel: accel, a: a}
		return resp, nil
	}
}

type dynamicResult struct {
	index int
	ch    Channel
	err   error
}

const maxItemRequeues = 3 // 单块跨通道换道重派上限（work 内部还各有重试），防坏块死循环

// phoneCooldown 手机通道某块失败后暂停派新块的时间（冷却结束自动重新上岗，不整集拉黑）；var 便于测试缩短
var phoneCooldown = 15 * time.Second

// slotLease 只在拿到共享槽位后才返回 true；拿不到不阻塞主循环收结果，杜绝等槽死锁。
func tryAcquireSlot(a *Acceleration) bool {
	if a == nil || a.Slots == nil {
		return true
	}
	select {
	case a.Slots <- struct{}{}:
		return true
	default:
		return false
	}
}

func releaseSlot(a *Acceleration) {
	if a != nil && a.Slots != nil {
		<-a.Slots
	}
}

// runDynamic 按通道配额维护各通道的在飞工人数：手机工人完成一块由手机岗位补人，不再被盒子顶替。
// 手机失败改为短暂冷却后重新上岗（不整集拉黑），失败块避开刚失败的通道换道重派，最多换道 maxItemRequeues 次。
func runDynamic(ctx context.Context, a *Acceleration, items []int, base Fetcher, work func(context.Context, int, Fetcher) error) error {
	return runDynamicWithTail(ctx, a, items, base, work, nil)
}

// split 只在普通队列和重试队列都空时调用。MP4 可复用已完成的编号接手一段尾部，HLS 不拆分片。
func runDynamicWithTail(ctx context.Context, a *Acceleration, items []int, base Fetcher, work func(context.Context, int, Fetcher) error, split func(context.Context, int) bool) error {
	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	results := make(chan dynamicResult, 64)
	var wg sync.WaitGroup
	var firstErr error
	next, active := 0, 0
	inFlight := map[string]int{}
	var pending []int
	requeues := map[int]int{}
	avoid := map[int]map[string]bool{}
	coolUntil := map[string]time.Time{}

	type role struct {
		ch    Channel
		count int
	}
	desiredRoles := func() []role {
		now := time.Now()
		var out []role
		idxOf := map[string]int{}
		for _, ch := range a.channels() {
			if ch.Phone {
				if until, ok := coolUntil[ch.ID]; ok && now.Before(until) {
					continue
				}
			}
			if i, ok := idxOf[ch.ID]; ok {
				out[i].count++
			} else {
				idxOf[ch.ID] = len(out)
				out = append(out, role{ch: ch, count: 1})
			}
		}
		return out
	}

	// 领取一个任务块：优先领 pending 中未被当前通道失败过的块；若剩余 pending 全部避开了当前通道但别的角色也接不了，则放开限制。
	popItem := func(ch Channel) (int, bool) {
		for i, idx := range pending {
			if !avoid[idx][ch.ID] {
				pending = append(pending[:i], pending[i+1:]...)
				return idx, true
			}
		}
		if next < len(items) {
			idx := items[next]
			next++
			return idx, true
		}
		if len(pending) > 0 {
			// 只剩当前通道避开的重派块：查看是否还有其他未避开且未冷却的角色能接
			othersAvailable := false
			avoidSet := avoid[pending[0]]
			for _, ch2 := range a.channels() {
				if ch2.ID != ch.ID && !avoidSet[ch2.ID] {
					if until, ok := coolUntil[ch2.ID]; ch2.Phone && ok && time.Now().Before(until) {
						continue
					}
					othersAvailable = true
					break
				}
			}
			if !othersAvailable {
				delete(avoid, pending[0])
			}
		}
		return 0, false
	}

	start := func(ch Channel, idx int, accel bool) {
		active++
		inFlight[ch.ID]++
		wg.Add(1)
		go func() {
			defer wg.Done()
			fetch := ch.Fetch
			if fetch == nil {
				fetch = base
			}
			if fetch == nil {
				fetch = func(context.Context, string, string) (*http.Response, error) {
					return nil, fmt.Errorf("下载通道不可用")
				}
			}
			err := work(cctx, idx, countedFetch(a, ch, accel, fetch))
			// 先归还名额再通知调度器，否则最后一次空闲通知可能早于槽位释放。
			releaseSlot(a)
			results <- dynamicResult{index: idx, ch: ch, err: err}
		}()
		if a != nil && a.OnStats != nil {
			a.OnStats(active)
		}
	}

	for active > 0 || next < len(items) || len(pending) > 0 {
		if firstErr != nil || cctx.Err() != nil {
			break
		}
		// 每轮每个角色最多补 1 人再轮下一个，公平交错占用共享槽，盒子不会先把槽吃光而饿死手机岗位。
		startedRound := false
		for {
			progressed := false
			for _, r := range desiredRoles() {
				if firstErr != nil || cctx.Err() != nil || next >= len(items) && len(pending) == 0 {
					break
				}
				if inFlight[r.ch.ID] >= r.count {
					continue
				}
				idx, ok := popItem(r.ch)
				if !ok {
					continue
				}
				if !tryAcquireSlot(a) {
					pending = append(pending, idx)
					continue
				}
				// 盒子的第一条通道是普通下载，其余盒子和手机工人都计入加速贡献。
				accel := a.enabled() && (r.ch.Phone || r.ch.ID != "box" || active > 0)
				start(r.ch, idx, accel)
				progressed, startedRound = true, true
			}
			if !progressed {
				break
			}
		}
		if active == 0 {
			if !startedRound {
				// 还有任务没派出去，只是共享槽暂时被别的集占满：短等再试，绝不提前退出漏块
				select {
				case <-cctx.Done():
				case <-time.After(20 * time.Millisecond):
				}
			}
			continue
		}
		select {
		case res := <-results:
			active--
			inFlight[res.ch.ID]--
			if a != nil && a.OnStats != nil {
				a.OnStats(active)
			}
			if res.err != nil {
				if res.ch.Phone {
					coolUntil[res.ch.ID] = time.Now().Add(phoneCooldown)
				}
				if avoid[res.index] == nil {
					avoid[res.index] = map[string]bool{}
				}
				avoid[res.index][res.ch.ID] = true
				requeues[res.index]++
				if requeues[res.index] > maxItemRequeues {
					firstErr = res.err
					cancel()
				} else {
					pending = append(pending, res.index)
				}
			} else if split != nil && active > 0 && next == len(items) && len(pending) == 0 && a.enabled() && cctx.Err() == nil {
				// 让刚完成工作的通道帮忙。先确认它还在线、有配额且拿到了槽位，再改变区间归属。
				for _, r := range desiredRoles() {
					if r.ch.ID != res.ch.ID || inFlight[r.ch.ID] >= r.count || !tryAcquireSlot(a) {
						continue
					}
					if split(cctx, res.index) {
						delete(avoid, res.index)
						delete(requeues, res.index)
						start(r.ch, res.index, true)
					} else {
						releaseSlot(a)
					}
					break
				}
			}
		case <-cctx.Done():
		}
	}
	cancel()
	wgDone := make(chan struct{})
	go func() { wg.Wait(); close(wgDone) }()
	for {
		select {
		case <-wgDone:
			if err := ctx.Err(); err != nil {
				return err
			}
			return firstErr
		case <-results:
			// 取消退出阶段持续收走工人的收尾结果，任何并发上限下都不会卡在 wg.Wait()
		}
	}
}
