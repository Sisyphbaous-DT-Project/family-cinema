package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// 沿用 HTTP(S) 代理环境变量，不依赖特定终端或本地安装路径。
var client = &http.Client{Timeout: 20 * time.Second}

func fetch(url string) ([]byte, error) {
	resp, err := client.Get(url)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	const limit = 4 << 20
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if len(data) > limit {
		return nil, fmt.Errorf("响应超过 4 MiB")
	}
	return data, nil
}

const repo = "https://github.com/Predidit/Kazumi/"

type commit struct {
	OID          string
	ShortMessage string
}

// 历史页中的结构化数据只用于展示。页面格式变化时保留直达链接，不影响规则校验。
func recent(data []byte) []commit {
	_, raw, ok := bytes.Cut(data, []byte(`"commitGroups":`))
	if !ok {
		return nil
	}
	var groups []struct{ Commits []commit }
	if json.NewDecoder(bytes.NewReader(raw)).Decode(&groups) != nil {
		return nil
	}
	var list []commit
	for _, g := range groups {
		for _, c := range g.Commits {
			if len(c.OID) != 40 || c.ShortMessage == "" {
				continue
			}
			list = append(list, c)
			if len(list) == 2 {
				return list
			}
		}
	}
	return list
}

func history() bool {
	fmt.Println("\nKazumi 最近的解析变更")
	ok := true
	for _, path := range []string{"lib/services/plugin", "lib/webview/video", "lib/utils/m3u8_parser.dart", "lib/services/download/download_manager.dart"} {
		url := repo + "commits/main/" + path
		body, err := fetch(url)
		list := recent(body)
		if err != nil || len(list) == 0 {
			fmt.Println("  无法读取记录", url)
			ok = false
			continue
		}
		fmt.Println(path)
		for _, c := range list {
			fmt.Printf("  %q  %scommit/%s\n", strings.TrimSpace(c.ShortMessage), repo, c.OID)
		}
	}
	return ok
}
