package main

import (
	"context"
	"embed"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	animeapi "media-server/internal/anime/api"
	animerules "media-server/internal/anime/rules"
	animesync "media-server/internal/anime/rulesync"
)

// 编译进二进制的默认规则；运行时优先读磁盘上的 rules/ 目录。
// 盒子每天会自动从社区规则仓库同步到这个目录（见 internal/anime/rulesync），不用重编译。
//
//go:embed rules/*.json
var animeRulesFS embed.FS

// exeDir 可执行文件所在目录
func exeDir() string {
	exe, err := os.Executable()
	if err != nil {
		return "."
	}
	return filepath.Dir(exe)
}

// newStreamTransport 给番剧播放和下载用的独立连接池，不改动搜索/接口共用的全局 Transport
func newStreamTransport(base http.RoundTripper) http.RoundTripper {
	var t *http.Transport
	if bt, ok := base.(*http.Transport); ok && bt != nil {
		t = bt.Clone()
	} else if dt, ok := http.DefaultTransport.(*http.Transport); ok {
		t = dt.Clone()
	} else {
		return base
	}
	t.MaxIdleConns = 64
	t.MaxIdleConnsPerHost = 32
	t.IdleConnTimeout = 60 * time.Second
	t.TLSHandshakeTimeout = 10 * time.Second
	return t
}

// mountAnime 把番剧聚合接口（/api/anime/*）挂到 mux 上。
// 配置里 anime.enabled 为 false（或没加载配置，如单元测试）时什么也不做。
func mountAnime(mux *http.ServeMux) {
	ac := currentConfig().Anime
	if !ac.Enabled {
		return
	}
	base := httpClient
	if base == nil {
		base = &http.Client{Timeout: 15 * time.Second}
	}
	// 播放代理转发的是视频流，不能用带总超时的 client；传输参数克隆自抓取 Transport（保留自定义 DNS、CA），
	// 但放大空闲连接池：分段并发下载若 MaxIdleConnsPerHost=4，每拉一个小分段都要重新握手。
	stream := &http.Client{Transport: newStreamTransport(base.Transport)}

	rulesDir := ac.RulesDir
	if rulesDir == "" {
		rulesDir = filepath.Join(exeDir(), "rules")
	}
	cacheDir := ac.CacheDir
	if cacheDir == "" {
		cacheDir = filepath.Join(exeDir(), "anime-cache")
	}
	embedded, err := fs.Sub(animeRulesFS, "rules")
	if err != nil {
		embedded = nil
	}
	set := animerules.Load(rulesDir, embedded)
	var sources []animesync.Source
	for _, base := range ac.RuleSources {
		if u, err := url.Parse(base); err == nil && u.Host != "" {
			sources = append(sources, animesync.Source{Name: u.Host, Base: strings.TrimSuffix(base, "/") + "/"})
		}
	}

	a := animeapi.New(animeapi.Deps{
		HTTP:       base,
		StreamHTTP: stream,
		LookupIP: func(ctx context.Context, host string) ([]net.IP, error) {
			return customDNS.LookupIP(ctx, "ip4", host)
		},
		Rules:       set,
		CacheDir:    cacheDir,
		ImgCacheMB:  ac.ImgCacheMB,
		BangumiUA:   ac.BangumiUA,
		RuleSync:    ac.RuleSync,
		RulesDir:    rulesDir,
		RuleSources: sources,
	})
	a.Register(mux)
	a.Start(context.Background()) // 番剧播出时间、追番查更新、每天同步规则
	initAnimeDownload(mux, a)     // 番剧"下载到盒子"
	log.Printf("番剧聚合已启用: 规则 %d 条, 缓存目录 %s", len(set.All()), cacheDir)
}
