package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	animeapi "media-server/internal/anime/api"
	"media-server/internal/anime/dl"
	"media-server/internal/anime/rules"
)

func TestAnimeAccelerateToggle(t *testing.T) {
	oldTasks, oldAPI := animeDL.tasks, animeDL.api
	defer func() { animeDL.tasks, animeDL.api = oldTasks, oldAPI }()
	client := &http.Client{}
	animeDL.api = animeapi.New(animeapi.Deps{HTTP: client, StreamHTTP: client, Rules: rules.NewSet(nil)})
	rule := &rules.Rule{Name: "test", Version: "1"}
	task := newAnimeDLTask(rule, "1", "测试", "series", t.TempDir(), []animeDLEpisode{{Label: "第01集", File: "第01集.mp4", URL: "https://example.com/1"}})
	task.info.AccelSupported = true
	animeDL.tasks = []*animeDLTask{task}

	for _, enabled := range []bool{true, false} {
		req := httptest.NewRequest(http.MethodPost, "/api/anime/download/x/accelerate", strings.NewReader(`{"enabled":`+map[bool]string{true: "true", false: "false"}[enabled]+`}`))
		req.SetPathValue("id", task.info.ID)
		rec := httptest.NewRecorder()
		handleAnimeAccelerate(rec, req)
		var res struct {
			OK      bool `json:"ok"`
			Enabled bool `json:"enabled"`
		}
		if err := json.NewDecoder(rec.Body).Decode(&res); err != nil || !res.OK || res.Enabled != enabled {
			t.Fatalf("开关接口结果不对: %+v, %v", res, err)
		}
		if task.accel.Load() != enabled || task.info.AccelEnabled != enabled {
			t.Fatalf("原子开关和任务展示不一致: %v", enabled)
		}
	}
}

func TestAccelTextDefaultsAreSafe(t *testing.T) {
	rule := &rules.Rule{Name: "test", Version: "1"}
	task := newAnimeDLTask(rule, "1", "测试", "series", t.TempDir(), nil)
	if task.accel.Load() || task.info.AccelEnabled {
		t.Fatal("下载加速必须默认关闭")
	}
}

func TestAccelRatesHoldBetweenProgressSamples(t *testing.T) {
	s := newAccelTraffic()
	now := time.Now()
	s.lastAt = now.Add(-2 * time.Second)
	s.add(dl.Traffic{Channel: "phone-a", Phone: true, Accel: true, Bytes: 4 << 20})
	s.add(dl.Traffic{Channel: "box", Bytes: 2 << 20})
	run := &animeDLRun{active: []*animeDLSlot{{state: "running", traffic: s}}}
	for _, at := range []time.Time{now, now.Add(500 * time.Millisecond)} {
		info := TorrentTask{AccelEnabled: true}
		run.syncRates(&info, at)
		if info.SpeedKBs != 3072 || info.AccelSpeedKBs != 2048 || info.PhoneSpeedKBs != 2048 || info.AccelPhones != 1 {
			t.Fatalf("半秒内应沿用同一份速度和节点统计: %+v", info)
		}
	}
}

func TestAnimeTaskListUpdatesSpeedWithoutCompletedSegments(t *testing.T) {
	old := animeDL.tasks
	defer func() { animeDL.tasks = old }()
	task := &animeDLTask{info: TorrentTask{Status: "running", AccelEnabled: true}}
	animeDL.tasks = []*animeDLTask{task}
	task.run = &animeDLRun{t: task}
	for range 2 {
		s := newAccelTraffic()
		s.lastAt = time.Now().Add(-time.Second)
		s.conn.Store(3)
		s.add(dl.Traffic{Channel: "phone-a", Phone: true, Accel: true, Bytes: 1 << 20})
		task.run.active = append(task.run.active, &animeDLSlot{state: "running", traffic: s})
	}
	first := animeTaskList()[0]
	if first.BytesDone != 0 || first.SpeedKBs <= 0 || first.SpeedKBs != first.PhoneSpeedKBs ||
		first.SpeedKBs != first.AccelSpeedKBs || first.AccelPhones != 1 || first.AccelConnections != 6 {
		t.Fatalf("两集均在收分片时，应合计速度、去重手机，不能虚增已完成字节: %+v", first)
	}
	// 不触发进度回调，模拟页面继续轮询，检查实际返回的任务快照。
	for _, sl := range task.run.active {
		sl.traffic.add(dl.Traffic{Channel: "phone-a", Phone: true, Accel: true, Bytes: 16384})
		sl.traffic.lastAt = time.Now().Add(-5 * time.Second)
		sl.traffic.lastRead = time.Now().Add(-4 * time.Second)
		sl.traffic.phoneAt["phone-a"] = sl.traffic.lastRead
		sl.traffic.conn.Store(0)
	}
	idle := animeTaskList()[0]
	if idle.SpeedKBs != 0 || idle.AccelSpeedKBs != 0 || idle.PhoneSpeedKBs != 0 || idle.AccelPhones != 0 || idle.AccelConnections != 0 {
		t.Fatalf("没有新数据时不应继续显示旧速度及节点: %+v", idle)
	}
	s := task.run.active[0].traffic
	s.lastAt = time.Now().Add(-time.Second)
	s.add(dl.Traffic{Channel: "box", Bytes: 65536})
	if next := animeTaskList()[0]; next.SpeedKBs <= 0 || next.SpeedKBs > 64 || next.PhoneSpeedKBs != 0 {
		t.Fatalf("恢复后只应计算新收到的字节: %+v", next)
	}
}
