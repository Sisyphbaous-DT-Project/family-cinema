// Package engine 用 XPath 规则从视频站页面里取"搜索结果"和"选集列表"。
package engine

import (
	"bytes"
	"fmt"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/antchfx/htmlquery"
	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"

	"media-server/internal/anime/rules"
)

// Item 一条搜索结果（视频站里的一部番）
type Item struct {
	Name string `json:"name"`
	Src  string `json:"src"` // 详情页绝对地址
}

// Episode 一集
type Episode struct {
	Name string `json:"name"`
	URL  string `json:"url"` // 播放页绝对地址
}

// Road 一条播放线路（含若干集）
type Road struct {
	ID       string    `json:"id,omitempty"` // 站点的选集面板标识（有则保留）
	Name     string    `json:"name"`
	Episodes []Episode `json:"episodes"`
}

// decode 把页面字节按声明/探测到的编码转成 HTML 节点树。
// 站点不声明编码时 x/net 默认按 windows-1252 解，会把没有 meta 的 UTF-8 中文页面解坏，
// 这里在"没把握"且字节本身是合法 UTF-8 时直接按 UTF-8 处理。
func decode(body []byte, contentType string) (*html.Node, error) {
	head := body
	if len(head) > 2048 {
		head = head[:2048]
	}
	enc, _, certain := charset.DetermineEncoding(head, contentType)
	if !certain && utf8.Valid(body) {
		return htmlquery.Parse(bytes.NewReader(body))
	}
	out, err := enc.NewDecoder().Bytes(body)
	if err != nil {
		return nil, err
	}
	return htmlquery.Parse(bytes.NewReader(out))
}

// rel 规则里 "//xx" 形式的子选择器是相对于上级节点求值的，要写成 ".//xx"
func rel(path string) string {
	if strings.HasPrefix(path, "/") {
		return "." + path
	}
	return path
}

// searchExprs / chapterExprs 规则 XPath 模式实际交给 XPath 库的表达式：先做兼容改写（compatXPath），
// 子选择器再相对化（rel）。解析页面和更新前的检查（ValidateRule）都从这里取，两边保证一模一样。
type searchExprs struct{ list, name, result string }

func searchXPath(r *rules.Rule) searchExprs {
	return searchExprs{
		list:   compatXPath(r.SearchList),
		name:   rel(compatXPath(r.SearchName)),
		result: rel(compatXPath(r.SearchResult)),
	}
}

type chapterExprs struct {
	wholePage     bool // 个别旧规则把 chapterRoads 写成 "//"，含义是"整个页面就是一条线路"
	roads, result string
}

func chapterXPath(r *rules.Rule) chapterExprs {
	return chapterExprs{
		wholePage: strings.Trim(strings.TrimSpace(r.ChapterRoads), "/") == "",
		roads:     compatXPath(r.ChapterRoads),
		result:    rel(compatXPath(r.ChapterResult)),
	}
}

func cleanText(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

// hrefOf 取节点指向的链接：元素取自身 href，没有则找最近的祖先/后代 <a>；
// 规则若直接选中属性/文本节点，节点内容本身就是链接。
func hrefOf(n *html.Node) string {
	if n == nil {
		return ""
	}
	if n.Type != html.ElementNode {
		return strings.TrimSpace(n.Data)
	}
	if v := htmlquery.SelectAttr(n, "href"); v != "" {
		return strings.TrimSpace(v)
	}
	for p := n.Parent; p != nil; p = p.Parent {
		if p.Type == html.ElementNode && p.Data == "a" {
			if v := htmlquery.SelectAttr(p, "href"); v != "" {
				return strings.TrimSpace(v)
			}
		}
	}
	if a := htmlquery.FindOne(n, ".//a[@href]"); a != nil {
		return strings.TrimSpace(htmlquery.SelectAttr(a, "href"))
	}
	return ""
}

// absURL 把页面里的相对链接按页面地址补全成绝对地址
func absURL(pageURL, ref string) string {
	ref = strings.TrimSpace(ref)
	if ref == "" || strings.HasPrefix(ref, "javascript:") || strings.HasPrefix(ref, "#") {
		return ""
	}
	base, err := url.Parse(pageURL)
	if err != nil {
		return ref
	}
	u, err := url.Parse(ref)
	if err != nil {
		return ""
	}
	return base.ResolveReference(u).String()
}

// sameSiteHTTPS 有的站（如 AGE）在页面里写死 http:// 链接，而它的 http 端口根本不通。
// 链接与规则 baseURL 同域名、baseURL 是 https、链接却是 http 时，改用 https。
func sameSiteHTTPS(baseURL, link string) string {
	b, err1 := url.Parse(baseURL)
	l, err2 := url.Parse(link)
	if err1 != nil || err2 != nil || b.Scheme != "https" || l.Scheme != "http" || !strings.EqualFold(b.Host, l.Host) {
		return link
	}
	l.Scheme = "https"
	return l.String()
}

// queryAllXPath / queryOneXPath 把 XPath 库在求值阶段的 panic 也变成规则错误。
// 表达式编译通过后，遇到真实节点仍可能因函数参数类型不对而 panic，不能只靠更新前检查兜底。
func queryAllXPath(top *html.Node, expr string) (nodes []*html.Node, err error) {
	defer func() {
		if p := recover(); p != nil {
			nodes = nil
			err = fmt.Errorf("XPath 求值失败: %v", p)
		}
	}()
	return htmlquery.QueryAll(top, expr)
}

func queryOneXPath(top *html.Node, expr string) (node *html.Node, err error) {
	defer func() {
		if p := recover(); p != nil {
			node = nil
			err = fmt.Errorf("XPath 求值失败: %v", p)
		}
	}()
	return htmlquery.Query(top, expr)
}

// ParseSearch 按规则解析搜索结果页
func ParseSearch(r *rules.Rule, body []byte, contentType, pageURL string) ([]Item, error) {
	doc, err := decode(body, contentType)
	if err != nil {
		return nil, err
	}
	x := searchXPath(r)
	nodes, err := queryAllXPath(doc, x.list)
	if err != nil {
		return nil, fmt.Errorf("searchList 表达式无效: %w", err)
	}
	var items []Item
	seen := map[string]bool{}
	for _, n := range nodes {
		nameNode, err := queryOneXPath(n, x.name)
		if err != nil {
			return nil, fmt.Errorf("searchName 表达式无效: %w", err)
		}
		linkNode, err := queryOneXPath(n, x.result)
		if err != nil {
			return nil, fmt.Errorf("searchResult 表达式无效: %w", err)
		}
		name := ""
		if nameNode != nil {
			name = cleanText(htmlquery.InnerText(nameNode))
		}
		src := sameSiteHTTPS(r.BaseURL, absURL(pageURL, hrefOf(linkNode)))
		if name == "" || src == "" || seen[src] {
			continue
		}
		seen[src] = true
		items = append(items, Item{Name: name, Src: src})
	}
	return items, nil
}

// ParseChapters 按规则解析详情页里的线路与选集
func ParseChapters(r *rules.Rule, body []byte, contentType, pageURL string) ([]Road, error) {
	doc, err := decode(body, contentType)
	if err != nil {
		return nil, err
	}
	x := chapterXPath(r)
	var roadNodes []*html.Node
	if x.wholePage {
		roadNodes = []*html.Node{doc}
	} else if roadNodes, err = queryAllXPath(doc, x.roads); err != nil {
		return nil, fmt.Errorf("chapterRoads 表达式无效: %w", err)
	}
	labels := roadLabels(r.Name, doc, roadNodes)
	var roads []Road
	for i, rn := range roadNodes {
		epNodes, err := queryAllXPath(rn, x.result)
		if err != nil {
			return nil, fmt.Errorf("chapterResult 表达式无效: %w", err)
		}
		var eps []Episode
		for _, en := range epNodes {
			u := sameSiteHTTPS(r.BaseURL, absURL(pageURL, hrefOf(en)))
			if u == "" {
				continue
			}
			name := cleanText(htmlquery.InnerText(en))
			if name == "" {
				name = fmt.Sprintf("第%d集", len(eps)+1)
			}
			eps = append(eps, Episode{Name: name, URL: u})
		}
		if len(eps) == 0 {
			continue
		}
		road := labels[i]
		road.Name = firstNonEmpty(road.Name, fmt.Sprintf("线路 %d", len(roads)+1))
		road.Episodes = eps
		roads = append(roads, road)
	}
	return roads, nil
}
