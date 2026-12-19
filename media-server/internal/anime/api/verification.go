package api

import (
	"crypto/rand"
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"media-server/internal/anime/engine"
)

// 只有用户点 LMM 才创建。与后台播放解析的任务隔离，手机只展示待办，不自动打开验证窗口。
type verification struct {
	ID      string `json:"id"`
	Query   string `json:"q"`
	version string
	expires time.Time
}

type verificationQueue struct {
	mu      sync.Mutex
	pending []verification
}

var lmmDetail = regexp.MustCompile(`^https://www\.lmm21\.com/detail/[0-9]+\.html$`)

type verificationRequest struct {
	ID     string        `json:"id"`
	Query  string        `json:"q"`
	Cancel bool          `json:"cancel"`
	Items  []engine.Item `json:"items"`
}

func (a *API) handleVerification(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	rule := a.rules.Get("LMM")
	if rule == nil || rule.Unsupported() != "" || !rule.ManualSearch() {
		if r.Method == http.MethodGet {
			writeJSON(w, []verification{})
		} else {
			writeErr(w, http.StatusConflict, "当前 LMM 规则未开放手机验证")
		}
		return
	}
	var req verificationRequest
	if r.Method == http.MethodPost {
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
		dec.DisallowUnknownFields()
		mediaType, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
		if mediaType != "application/json" || dec.Decode(&req) != nil {
			writeErr(w, http.StatusBadRequest, "验证请求格式不正确")
			return
		}
	}
	result, status, reason := a.updateVerification(ruleKey(rule), r.Method == http.MethodGet, req)
	if reason != "" {
		writeErr(w, status, reason)
		return
	}
	writeJSON(w, result)
}

// 只在内存里更新和复制列表，写 HTTP 响应时不持锁。
func (a *API) updateVerification(version string, list bool, req verificationRequest) (any, int, string) {
	v := &a.verification
	now := time.Now()
	v.mu.Lock()
	defer v.mu.Unlock()
	v.pending = slices.DeleteFunc(v.pending, func(job verification) bool {
		return job.version != version || !now.Before(job.expires)
	})
	if list {
		return append([]verification{}, v.pending...), 0, ""
	}
	if req.ID == "" {
		q := strings.TrimSpace(req.Query)
		if q == "" || len(q) > 512 || req.Cancel || req.Items != nil {
			return nil, http.StatusBadRequest, "请输入有效的番名"
		}
		for _, job := range v.pending {
			if job.Query == q {
				return job, 0, ""
			}
		}
		if len(v.pending) >= 12 {
			return nil, http.StatusTooManyRequests, "待验证的番太多，请先在手机上处理"
		}
		job := verification{ID: rand.Text(), Query: q, version: version, expires: now.Add(5 * time.Minute)}
		v.pending = append(v.pending, job)
		return job, 0, ""
	}
	i := slices.IndexFunc(v.pending, func(job verification) bool { return job.ID == req.ID })
	if i < 0 {
		return nil, http.StatusGone, "请求已处理或已过期，请重新选择 LMM"
	}
	if !req.Cancel {
		// 只接收公开番名和站内详情地址，验证状态保留在手机，缓存与自动搜索共用。
		if len(req.Items) == 0 || len(req.Items) > 50 {
			return nil, http.StatusBadRequest, "没有可用的搜索结果，请换个关键词"
		}
		for j, it := range req.Items {
			name := strings.TrimSpace(it.Name)
			if name == "" || len(name) > 512 || !lmmDetail.MatchString(it.Src) {
				return nil, http.StatusBadRequest, "仅接受 LMM 公开作品链接"
			}
			req.Items[j].Name = name
		}
		a.searchCache.set(version+"|"+v.pending[i].Query, req.Items)
	}
	v.pending = slices.Delete(v.pending, i, i+1)
	return map[string]bool{"ok": true}, 0, ""
}
