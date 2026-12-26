package main

import (
	"context"
	"net"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"media-server/internal/anime/dl"
	"media-server/internal/anime/hls"
)

// accelTraffic 是一集的实时通道统计；任务页汇总所有正在下载的集。
type accelTraffic struct {
	mu            sync.Mutex
	total         int64
	accel         int64
	phone         int64
	lastAt        time.Time
	lastRead      time.Time
	lastAll       int64
	lastAcc       int64
	lastPh        int64
	lastRate      float64
	lastAccelRate float64
	lastPhoneRate float64
	phoneAt       map[string]time.Time
	conn          atomic.Int64
}

func newAccelTraffic() *accelTraffic {
	return &accelTraffic{lastAt: time.Now(), phoneAt: map[string]time.Time{}}
}

func (s *accelTraffic) add(tr dl.Traffic) {
	s.mu.Lock()
	s.lastRead = time.Now()
	s.total += tr.Bytes
	if tr.Accel {
		s.accel += tr.Bytes
	}
	if tr.Phone {
		s.phone += tr.Bytes
		s.phoneAt[tr.Channel] = s.lastRead
	}
	s.mu.Unlock()
}

// 三种速度共用采样窗口。分片没收齐也能测速，连续轮询不足一秒时沿用上次结果。
func (s *accelTraffic) rates(now time.Time, active bool, phones map[string]bool) (total, accel, phone float64, connections int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// 停留在别的页面时可能很久没人轮询，回来后不能拿停传前的零星字节算速度。
	if !active || now.Sub(s.lastRead) >= time.Second {
		s.lastRate, s.lastAccelRate, s.lastPhoneRate = 0, 0, 0
		s.lastAll, s.lastAcc, s.lastPh, s.lastAt = s.total, s.accel, s.phone, now
	} else if el := now.Sub(s.lastAt); el >= time.Second {
		divisor := 1024 * el.Seconds()
		s.lastRate = float64(s.total-s.lastAll) / divisor
		s.lastAccelRate = float64(s.accel-s.lastAcc) / divisor
		s.lastPhoneRate = float64(s.phone-s.lastPh) / divisor
		s.lastAll, s.lastAcc, s.lastPh, s.lastAt = s.total, s.accel, s.phone, now
	}
	if !active {
		return 0, 0, 0, 0
	}
	for id, at := range s.phoneAt {
		if now.Sub(at) <= 3*time.Second {
			phones[id] = true
		}
	}
	return s.lastRate, s.lastAccelRate, s.lastPhoneRate, int(s.conn.Load())
}

// 任务页轮询也调用这里。没有新分段、网络停住或只剩拼接时，旧速度不应一直挂着。
func (r *animeDLRun) syncRates(x *TorrentTask, now time.Time) {
	x.SpeedKBs, x.AccelSpeedKBs, x.PhoneSpeedKBs = 0, 0, 0
	x.AccelPhones, x.AccelConnections = 0, 0
	phones := map[string]bool{}
	for _, sl := range r.active {
		if sl.traffic == nil {
			continue
		}
		speed, accel, phone, conn := sl.traffic.rates(now, sl.state == "running", phones)
		x.SpeedKBs += speed
		x.AccelConnections += conn
		if x.AccelEnabled {
			x.AccelSpeedKBs += accel
			x.PhoneSpeedKBs += phone
		}
	}
	if x.AccelEnabled {
		x.AccelPhones = len(phones)
	}
}

// newEpisodeAcceleration 把一集接到任务级开关与全部在线手机上。
// 所有节点都只连接家里的 WiFi；没有蜂窝网络或系统代理切换。
func newEpisodeAcceleration(t *animeDLTask, sl *animeDLSlot, target hls.Target) *dl.Acceleration {
	stats := sl.traffic
	base := target
	return &dl.Acceleration{
		Enabled: t.accel.Load,
		Slots:   t.accelSlots,
		Channels: func() []dl.Channel {
			channels := []dl.Channel{{
				ID: "box",
				Fetch: func(ctx context.Context, rawURL, rng string) (*http.Response, error) {
					return animeDL.api.Fetch(ctx, base, rawURL, rng)
				},
			}}
			for _, node := range animeDL.api.RelayNodes() {
				relayURL := "http://" + net.JoinHostPort(node.Addr, strconv.Itoa(node.Port)) + "/relay"
				if target.Relay != "" && target.Relay == relayURL {
					continue // 目标本身已由这台手机代取，box 通道已经走它，不再叠一层代取通道
				}
				nodeID, fallbackToken := node.ID, node.Token
				channels = append(channels, dl.Channel{
					ID: nodeID, Phone: true,
					Fetch: func(ctx context.Context, rawURL, rng string) (*http.Response, error) {
						relayTarget := base
						relayTarget.Relay = relayURL
						// 每次取手机最新轮询上报的 ticket：任务跑过一小时后旧 ticket 会过期，不能把 token 写死
						relayTarget.RelayToken = fallbackToken
						for _, cur := range animeDL.api.RelayNodes() {
							if cur.ID == nodeID && cur.Token != "" {
								relayTarget.RelayToken = cur.Token
								break
							}
						}
						return animeDL.api.Fetch(ctx, relayTarget, rawURL, rng)
					},
				})
			}
			return channels
		},
		OnTraffic: stats.add,
		OnStats:   func(n int) { stats.conn.Store(int64(n)) },
		OnSupport: func(ok bool) {
			t.update(func(info *TorrentTask) {
				info.AccelSupported = ok
				if ok {
					info.AccelReason = ""
				} else {
					info.AccelReason = "这个视频不支持分段，已按原方式下载"
				}
			})
		},
	}
}
