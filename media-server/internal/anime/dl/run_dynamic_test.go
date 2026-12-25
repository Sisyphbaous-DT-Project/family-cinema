package dl

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// 回归「手机每集只下开局那一段」：手机工人先完成时，它的岗位必须由手机自己补上，整集持续有手机在干活。
func TestRunDynamicKeepsPhoneWorkersBusyUntilTail(t *testing.T) {
	var phoneCount, doneSeq, phoneMaxSeq atomic.Int32
	fakeFetch := func(id string) Fetcher {
		return func(ctx context.Context, u, r string) (*http.Response, error) {
			delay := 10 * time.Millisecond
			if id == "phone-a" {
				delay = 3 * time.Millisecond
			}
			select {
			case <-time.After(delay):
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			if id == "phone-a" {
				phoneCount.Add(1)
			}
			seq := doneSeq.Add(1)
			if id == "phone-a" {
				for {
					old := phoneMaxSeq.Load()
					if seq <= old || phoneMaxSeq.CompareAndSwap(old, seq) {
						break
					}
				}
			}
			return nil, nil
		}
	}
	items := make([]int, 40)
	for i := range items {
		items[i] = i
	}
	a := &Acceleration{
		Enabled: func() bool { return true },
		Channels: func() []Channel {
			return []Channel{
				{ID: "box", Fetch: fakeFetch("box")},
				{ID: "phone-a", Phone: true, Fetch: fakeFetch("phone-a")},
			}
		},
		BoxParallel: 4, PhoneParallel: 2, MaxParallel: 12,
	}
	work := func(ctx context.Context, _ int, f Fetcher) error {
		_, err := f(ctx, "http://placeholder", "")
		return err
	}
	if err := runDynamic(context.Background(), a, items, nil, work); err != nil {
		t.Fatal(err)
	}
	if doneSeq.Load() != 40 {
		t.Fatalf("完成块数不对: %d", doneSeq.Load())
	}
	// 若只有开局手机能领到块，phoneCount 会只有 2、phoneMaxSeq 也只有 1~2；正确补人时手机参与约三分之二且到收尾
	if phoneCount.Load() < 10 || phoneMaxSeq.Load() < 30 {
		t.Fatalf("手机未持续参与整集下载: phoneCount=%d phoneMaxSeq=%d (total=%d)", phoneCount.Load(), phoneMaxSeq.Load(), doneSeq.Load())
	}
}

// 手机某块失败一次后：进入短暂冷却而不是整集永久拉黑，冷却结束后继续领新块，所有块恰好各成功一次
func TestRunDynamicPhoneCooldownThenRejoins(t *testing.T) {
	oldCd := phoneCooldown
	phoneCooldown = 50 * time.Millisecond
	defer func() { phoneCooldown = oldCd }()

	var phoneTries atomic.Int32
	var okMu sync.Mutex
	seenOK := map[int]int{}

	a := &Acceleration{
		Enabled: func() bool { return true },
		Channels: func() []Channel {
			return []Channel{
				{ID: "box", Fetch: func(context.Context, string, string) (*http.Response, error) {
					time.Sleep(5 * time.Millisecond)
					return nil, nil
				}},
				{ID: "phone-a", Phone: true, Fetch: func(context.Context, string, string) (*http.Response, error) {
					n := phoneTries.Add(1)
					if n == 1 {
						return nil, errors.New("simulated phone hiccup")
					}
					time.Sleep(2 * time.Millisecond)
					return nil, nil
				}},
			}
		},
		BoxParallel: 2, PhoneParallel: 2, MaxParallel: 8,
	}
	items := make([]int, 30)
	for i := range items {
		items[i] = i
	}
	err := runDynamic(context.Background(), a, items, nil, func(ctx context.Context, idx int, f Fetcher) error {
		_, err := f(ctx, "http://x", "")
		if err == nil {
			okMu.Lock()
			seenOK[idx]++
			okMu.Unlock()
		}
		return err
	})
	if err != nil {
		t.Fatalf("手机一次抖动不应让整集失败: %v", err)
	}
	if phoneTries.Load() < 6 {
		t.Fatalf("手机在失败一次后未重新上岗参与后续块下载: phoneTries=%d", phoneTries.Load())
	}
	for i := range items {
		if seenOK[i] != 1 {
			t.Fatalf("第 %d 块成功次数应为 1，实际 %d", i, seenOK[i])
		}
	}
}

type slowBody struct {
	rc    io.ReadCloser
	delay time.Duration
	maxN  int
}

func (s *slowBody) Read(p []byte) (int, error) {
	time.Sleep(s.delay)
	if len(p) > s.maxN {
		p = p[:s.maxN]
	}
	return s.rc.Read(p)
}
func (s *slowBody) Close() error { return s.rc.Close() }

// MP4 分块开启加速时，手机慢流被检测取消后应直接换给盒子通道续传完成，不在手机原地反复重试，产物逐字节一致
func TestDirectRangedSlowPhoneSwitchesToBox(t *testing.T) {
	oldAfter, oldMin := directSlowCheckAfter, directSlowMinBytes
	directSlowCheckAfter = 30 * time.Millisecond
	directSlowMinBytes = 256 << 10
	defer func() { directSlowCheckAfter, directSlowMinBytes = oldAfter, oldMin }()

	body := accelVideo(2*directChunkSize + 12345)
	srv := rangeServer(t, body, true, false)
	defer srv.Close()

	baseBox := func(ctx context.Context, u, rng string) (*http.Response, error) {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if rng != "" {
			req.Header.Set("Range", rng)
		}
		return srv.Client().Do(req)
	}
	var slowPhoneCalls atomic.Int32
	slowPhone := func(ctx context.Context, u, rng string) (*http.Response, error) {
		slowPhoneCalls.Add(1)
		resp, err := baseBox(ctx, u, rng)
		if err != nil {
			return nil, err
		}
		resp.Body = &slowBody{rc: resp.Body, delay: 20 * time.Millisecond, maxN: 8 << 10}
		return resp, nil
	}

	dir := t.TempDir()
	out := dir + "/out.mp4"
	_, err := Download(context.Background(), Options{
		Fetch: baseBox, URL: srv.URL, Kind: "mp4", WorkDir: dir, Out: out,
		Accel: &Acceleration{
			Enabled: func() bool { return true },
			Channels: func() []Channel {
				return []Channel{{ID: "box", Fetch: baseBox}, {ID: "phone-slow", Phone: true, Fetch: slowPhone}}
			},
		},
	})
	if err != nil {
		t.Fatalf("慢手机通道应被切换掉、由盒子完成下载: %v", err)
	}
	got, err := os.ReadFile(out)
	if err != nil || !bytes.Equal(got, body) {
		t.Fatalf("慢流换道后产物内容不一致: len=%d want=%d err=%v", len(got), len(body), err)
	}
	// 手机流 20ms 才出 8KB（约 400KB/s），慢流检测 30ms 不到 256KB 应触发换道，而不是每块都在手机上从头重下两次
	if slowPhoneCalls.Load() > 6 {
		t.Fatalf("慢手机通道被原地反复重试太多次: calls=%d", slowPhoneCalls.Load())
	}
}
