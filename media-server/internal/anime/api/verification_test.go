package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"media-server/internal/anime/engine"
	"media-server/internal/anime/rules"
)

func TestManualSearch(t *testing.T) {
	r := &rules.Rule{
		Name: "LMM", Version: "2.7", BaseURL: "https://www.lmm21.com",
		SearchURL:  "https://www.lmm21.com/vod/search.html?wd=@keyword",
		SearchList: "//div", ChapterRoads: "//ul", AntiCrawler: rules.AntiCrawler{Enabled: true},
	}
	a := &API{rules: rules.NewSet([]*rules.Rule{r}), searchCache: newTTLCache[[]engine.Item](time.Minute)}
	mux := http.NewServeMux()
	a.Register(mux)
	call := func(path, body string, code int) string {
		t.Helper()
		method := "GET"
		if body != "" {
			method = "POST"
		}
		req := httptest.NewRequest(method, "/api/anime/source/"+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		if w.Code != code {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body)
		}
		return strings.TrimSpace(w.Body.String())
	}
	const search = "search?rule=LMM&q=demo"
	if !strings.Contains(call(search, "", 200), "manualSearch") || call("verification", "", 200) != "[]" {
		t.Fatal("日常搜索不能自动向手机发起验证")
	}
	create := func() string {
		t.Helper()
		var job verification
		data := call("verification", `{"q":"demo"}`, 200)
		if json.Unmarshal([]byte(data), &job) != nil || job.ID == "" || job.Query != "demo" {
			t.Fatal(data)
		}
		return job.ID
	}
	id := create()
	if create() != id || !strings.Contains(call("verification", "", 200), id) {
		t.Fatal("同一部番的待验证任务应合并")
	}
	submit := func(link string, code int) {
		t.Helper()
		call("verification", `{"id":"`+id+`","items":[{"name":"demo","src":"`+link+`"}]}`, code)
	}
	submit("https://example.org/detail/1.html", 400)
	submit(r.BaseURL+"/detail/1.html?extra=1", 400)
	const link = "https://www.lmm21.com/detail/1.html"
	submit(link, 200)
	if !strings.Contains(call(search, "", 200), link) || call("verification", "", 200) != "[]" {
		t.Fatal("验证完成应清除红点，并可从原搜索入口读取结果")
	}
	submit(link, 410)
	id = create()
	call("verification", `{"id":"`+id+`","cancel":true}`, 200)
	submit(link, 410)
	id = create()
	a.verification.pending[0].expires = time.Now().Add(-time.Second)
	submit(link, 410)
	id = create()
	next := *r
	next.Version = "2.8"
	a.rules.Replace([]*rules.Rule{&next})
	submit(link, 410)
	if strings.Contains(call(search, "", 200), link) {
		t.Fatal("规则换版不能沿用旧搜索缓存")
	}
}
