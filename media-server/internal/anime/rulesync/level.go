package rulesync

import (
	"context"
	"regexp"
	"strconv"
	"time"
)

const LevelPath = "lib/request/config/api_endpoints.dart"

// DefaultLevelURLs 与自定义片源仓库独立，指向 Kazumi 引擎源码。
var DefaultLevelURLs = []string{
	"https://gh-proxy.org/https://raw.githubusercontent.com/Predidit/Kazumi/main/" + LevelPath,
	"https://raw.gitcode.com/gh_mirrors/ka/Kazumi/raw/main/" + LevelPath,
}

var levelPattern = regexp.MustCompile(`(?m)^[ \t]*static\s+const\s+int\s+apiLevel\s*=\s*([0-9]+)\s*;`)

// ParseLevel 只识别明确的等级声明。上游改格式时按未知处理，不猜数字。
func ParseLevel(data []byte) int {
	m := levelPattern.FindSubmatch(data)
	if m == nil {
		return 0
	}
	n, err := strconv.ParseInt(string(m[1]), 10, 32)
	if err != nil {
		return 0
	}
	return int(n)
}

// 两个镜像可能有时差。等级查询失败不更改规则同步结果，也不触发删站或加速重试。
func (s *Syncer) checkLevel(ctx context.Context) int {
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	levels := make(chan int, len(s.o.LevelURLs))
	for _, u := range s.o.LevelURLs {
		go func() {
			body, _ := s.get(ctx, u, 256<<10)
			levels <- ParseLevel(body)
		}()
	}
	best := 0
	for range s.o.LevelURLs {
		best = max(best, <-levels)
	}
	return best
}
