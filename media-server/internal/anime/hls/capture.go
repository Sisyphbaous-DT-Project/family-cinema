package hls

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 非 GET 清单只能用手机已经读到的那份。相同网址可能对应不同剧集，按独立编号保存。
const (
	maxPlaylistBody = 512 << 10
	maxPlaylists    = 16
	playlistTTL     = 20 * time.Minute
)

var errExpiredPlaylist = errors.New("手机播放清单已过期，请重新解析")

type captured struct {
	url, body string
	until     time.Time
}

type playlistStore struct {
	mu      sync.Mutex
	seq     uint64
	entries map[uint64]captured
}

// Child 只继承拉流参数。分片、子清单、密钥走正常网络请求。
func (t Target) Child(raw string) Target {
	t.URL, t.PlaylistID = raw, 0
	return t
}

func (s *playlistStore) get(t Target) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.entries[t.PlaylistID]
	return c.body, ok && c.url == t.URL && time.Now().Before(c.until)
}

func (p *Proxy) Available(t Target) bool {
	if t.PlaylistID == 0 {
		return true
	}
	_, ok := p.playlists.get(t)
	return ok
}

func (s *playlistStore) put(raw, body string) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.entries == nil {
		s.entries = make(map[uint64]captured)
	}
	s.seq++
	id := s.seq
	if id > maxPlaylists {
		delete(s.entries, id-maxPlaylists)
	}
	s.entries[id] = captured{raw, body, time.Now().Add(playlistTTL)}
	time.AfterFunc(playlistTTL, func() {
		s.mu.Lock()
		delete(s.entries, id)
		s.mu.Unlock()
	})
	return id
}

func (s *playlistStore) response(ctx context.Context, method string, t Target) (*http.Response, error) {
	body, ok := s.get(t)
	if !ok {
		return nil, errExpiredPlaylist
	}
	req, err := http.NewRequestWithContext(ctx, method, t.URL, nil)
	if err != nil {
		return nil, ErrBadTarget
	}
	size := len(body)
	if method == http.MethodHead {
		body = ""
	}
	return &http.Response{
		Request: req, StatusCode: http.StatusOK, ContentLength: int64(size),
		Header: http.Header{"Content-Type": {"application/vnd.apple.mpegurl"}, "Content-Length": {strconv.Itoa(size)}},
		Body:   io.NopCloser(strings.NewReader(body)),
	}, nil
}

// Capture 不重放原请求。以最终响应 URL 展开相对地址，先验证能取到子清单或首个分片，
// 这样即使根清单已经在手里，也只有盒子直连失败后才会尝试手机代取。
func (p *Proxy) Capture(ctx context.Context, t Target, body string) (Target, error) {
	base, err := url.Parse(t.URL)
	if err != nil || base.Hostname() == "" || base.User != nil || (base.Scheme != "http" && base.Scheme != "https") {
		return Target{}, ErrBadTarget
	}
	body = strings.TrimSpace(strings.TrimPrefix(body, "\ufeff"))
	if len(body) > maxPlaylistBody || !(strings.HasPrefix(body, "#EXTM3U\n") || strings.HasPrefix(body, "#EXTM3U\r\n")) {
		return Target{}, errors.New("手机返回的播放清单无效或过大")
	}
	if err := p.guard(ctx, base.Hostname()); err != nil {
		return Target{}, err
	}
	// 页面提供的清单可能指向不同主机，不能把原请求的 Cookie 一并转交。
	t.Cookie = ""
	var first string
	var master bool
	for line := range strings.SplitSeq(body, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "#EXT-X-STREAM-INF:") {
			master = true
		}
		if !strings.HasPrefix(line, "#") {
			first = line
			break
		}
	}
	if first == "" {
		return Target{}, errors.New("播放清单没有分片")
	}
	ref, err := base.Parse(first)
	if err != nil {
		return Target{}, ErrBadTarget
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	// 和实际 HLS 分片一样不加 Range。有些站拒绝小范围请求，探测只读开头就关闭。
	resp, err := p.Open(ctx, http.MethodGet, t.Child(ref.String()), "")
	if err != nil {
		return Target{}, errors.New("无法读取清单中的首个资源")
	}
	defer resp.Body.Close()
	head, err := io.ReadAll(io.LimitReader(resp.Body, 64))
	if err != nil || len(head) == 0 || resp.StatusCode != 200 && resp.StatusCode != 206 ||
		master && !IsM3U8(head) || strings.HasPrefix(http.DetectContentType(head), "text/html") {
		return Target{}, errors.New("清单中的首个资源不可用")
	}
	t.PlaylistID = p.playlists.put(t.URL, body)
	return t, nil
}
