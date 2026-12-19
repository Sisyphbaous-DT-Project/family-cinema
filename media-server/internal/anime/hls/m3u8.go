package hls

import (
	"bytes"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// IsM3U8 按内容判断是不是 m3u8（比看 Content-Type 可靠，很多 CDN 把它标成 text/plain）
func IsM3U8(head []byte) bool {
	head = bytes.TrimPrefix(head, []byte("\xef\xbb\xbf"))
	return bytes.HasPrefix(bytes.TrimSpace(head), []byte("#EXTM3U"))
}

var uriAttr = regexp.MustCompile(`URI="([^"]*)"`)

// Rewrite 把清单里的所有地址（分片、子清单、密钥、init 段等）解析成绝对地址后交给 wrap 改写。
func Rewrite(body []byte, base *url.URL, wrap func(abs string) string) []byte {
	resolve := func(ref string) string {
		u, err := url.Parse(strings.TrimSpace(ref))
		if err != nil {
			return ref
		}
		return base.ResolveReference(u).String()
	}
	text := strings.ReplaceAll(string(body), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		t := strings.TrimSpace(line)
		switch {
		case t == "":
		case strings.HasPrefix(t, "#"):
			if strings.Contains(t, "URI=\"") {
				lines[i] = uriAttr.ReplaceAllStringFunc(t, func(m string) string {
					sub := uriAttr.FindStringSubmatch(m)
					if sub[1] == "" || strings.HasPrefix(sub[1], "data:") {
						return m
					}
					return `URI="` + wrap(resolve(sub[1])) + `"`
				})
			}
		default:
			lines[i] = wrap(resolve(t))
		}
	}
	return []byte(strings.Join(lines, "\n"))
}

// 有些站把片头、正片、片尾甚至普通切片都放在不同的间断组，组长不代表内容。
// 只去除前后都有正片且能辨认的短插播。保留首尾、未知组和依赖连续序号或偏移量的清单。
var adPath = regexp.MustCompile(`(?i)(?:^|/)(?:ads?|advert)(?:/|[-_.]|[0-9]+\.)`)

func FilterAds(body []byte) []byte {
	if !bytes.Contains(body, []byte("#EXT-X-DISCONTINUITY")) ||
		!bytes.Contains(body, []byte("#EXT-X-ENDLIST")) ||
		bytes.Contains(body, []byte("#EXT-X-KEY:")) || bytes.Contains(body, []byte("#EXT-X-BYTERANGE:")) ||
		bytes.Contains(body, []byte("#EXT-X-MAP:")) {
		return body
	}
	lines := strings.Split(strings.ReplaceAll(string(body), "\r\n", "\n"), "\n")
	var out []string
	start, kept := -1, 0
	var elapsed, duration float64
	var parts []float64
	named := true
	for i, line := range lines {
		t := strings.TrimSpace(line)
		switch {
		case t == "#EXT-X-DISCONTINUITY":
			if start >= 0 && duration > 0 && duration <= 30 && elapsed >= 60 && (named || knownBreak(parts, elapsed)) {
				// 只有后面确实还有媒体才移除，后一个间断标记随正片保留。
				if !hasMedia(lines[i+1:]) {
					break
				}
				out = append(out, lines[kept:start]...)
				kept = i
			}
			elapsed += duration
			start = i
			parts = parts[:0]
			duration = 0
			named = true
		case strings.HasPrefix(t, "#EXTINF:"):
			dur := parseDur(t)
			if !(dur > 0) {
				return body
			}
			parts = append(parts, dur)
			duration += dur
		case t != "" && !strings.HasPrefix(t, "#"):
			if len(parts) == 0 {
				return body
			}
			if named {
				u, err := url.Parse(t)
				named = err == nil && adPath.MatchString(u.Path)
			}
		}
	}
	if kept == 0 {
		return body
	}
	out = append(out, lines[kept:]...)
	return []byte(strings.Join(out, "\n"))
}

func hasMedia(lines []string) bool {
	for _, line := range lines {
		if strings.HasPrefix(strings.TrimSpace(line), "#EXTINF:") {
			return true
		}
	}
	return false
}

// 多集实际清单在约五分钟处重复出现同一段 25.76 秒插播。
// 位置、分片数、各片时长都要吻合；其他类似长度的正片不做猜测。
func knownBreak(parts []float64, elapsed float64) bool {
	if elapsed < 290 || elapsed > 320 || len(parts) != 7 || parts[6] != 1.76 {
		return false
	}
	for _, part := range parts[:6] {
		if part != 4 {
			return false
		}
	}
	return true
}

func parseDur(extinf string) float64 {
	v := strings.TrimPrefix(extinf, "#EXTINF:")
	if i := strings.IndexByte(v, ','); i >= 0 {
		v = v[:i]
	}
	f, _ := strconv.ParseFloat(strings.TrimSpace(v), 64)
	return f
}
