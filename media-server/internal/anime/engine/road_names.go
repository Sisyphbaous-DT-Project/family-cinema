package engine

import (
	"strings"

	"github.com/antchfx/htmlquery"
	"golang.org/x/net/html"
)

// 只补充展示信息，不改变上游的分组、顺序和播放地址。标签数要在跳过空线路之前核对。
func roadLabels(site string, doc *html.Node, nodes []*html.Node) []Road {
	labels := make([]Road, len(nodes))
	switch site {
	case "AGE", "Fantuan", "dalvdm":
		// 标签顺序可能与选集面板不同，按标签指向的面板配对。
		tabs := make(map[string]string)
		for _, tab := range htmlquery.Find(doc, "//*[@data-bs-target or starts-with(@href, '#playlist')]") {
			ref := firstNonEmpty(htmlquery.SelectAttr(tab, "data-bs-target"), htmlquery.SelectAttr(tab, "href"))
			if strings.HasPrefix(ref, "#") {
				tabs[ref[1:]] = tabText(tab)
			}
		}
		for i, node := range nodes {
			id := htmlquery.SelectAttr(node, "id")
			if id != "" {
				labels[i] = Road{ID: id, Name: tabs[id]}
			}
		}
	case "mifun":
		// 同一编号在不同作品里对应的云线路会变。用标签指向的剧集链接配对，保留原分组顺序。
		tabs := make(map[string]string)
		for _, tab := range htmlquery.Find(doc, "//*[contains(@class,'hl-plays-from')]/a[@href]") {
			tabs[hrefOf(tab)] = firstNonEmpty(cleanText(htmlquery.SelectAttr(tab, "alt")), tabText(tab))
		}
		for i, node := range nodes {
			for _, ep := range htmlquery.Find(node, ".//a[contains(@href,'/vodplay/')]") {
				if name := tabs[hrefOf(ep)]; name != "" {
					labels[i].Name = name
					break
				}
			}
		}
	case "blbl", "LMM", "mgnacg", "DM84":
		// 这几站按标签位置切换列表，播放页 URL 中的 sid 未必等于标签序号。
		xpath := "//div[@id='play_list']/preceding-sibling::ul[contains(@class,'play_from')]/li"
		switch site {
		case "blbl", "LMM":
			xpath = "//*[@data-dropdown-value and contains(@class,'module-tab-item')]"
		case "mgnacg":
			// 详情页与播放页复用这一组标签，只有播放页带 data-form。
			xpath = "//div[contains(@class,'anthology-tab')]//a[contains(@class,'swiper-slide')]"
		}
		tabs := htmlquery.Find(doc, xpath)
		if len(tabs) == len(nodes) {
			for i, tab := range tabs {
				labels[i].Name = firstNonEmpty(cleanText(htmlquery.SelectAttr(tab, "data-dropdown-value")), tabText(tab))
			}
		}
	case "7sefun":
		for i, node := range nodes {
			if !strings.Contains(htmlquery.SelectAttr(node, "class"), "vod-play-list-container") {
				continue
			}
			if tab := htmlquery.FindOne(node, "preceding-sibling::*[1]//span[@class='chat-stream-bfq']"); tab != nil {
				labels[i].Name = tabText(tab)
			}
		}
	}
	return labels
}

// 只读按钮自己的文字，避免把图标、VIP 标记、集数徽章拼进线路名。
func tabText(tab *html.Node) string {
	var text strings.Builder
	for n := tab.FirstChild; n != nil; n = n.NextSibling {
		if n.Type == html.TextNode {
			text.WriteString(n.Data)
		}
	}
	return cleanText(text.String())
}
