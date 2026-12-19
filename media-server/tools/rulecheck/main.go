// 在 media-server 目录运行 go run ./tools/rulecheck。只读检查，既不访问片源站，也不写入盒子。
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"sync"

	"media-server/internal/anime/engine"
	"media-server/internal/anime/rules"
	"media-server/internal/anime/rulesync"
)

const raw = "https://raw.githubusercontent.com/Predidit/"

type entry struct {
	Name    string
	Version json.RawMessage
}

// 以实际解码结构为准，检查嵌套配置。请求头、查询参数、正文等自由字典不属于规则字段。
func unknownFields(obj map[string]any, typ reflect.Type, prefix string, out map[string]bool) {
	for typ.Kind() == reflect.Pointer {
		typ = typ.Elem()
	}
	if typ.Kind() != reflect.Struct {
		return
	}
	known := map[string]reflect.Type{}
	for i := 0; i < typ.NumField(); i++ {
		f := typ.Field(i)
		if name, _, _ := strings.Cut(f.Tag.Get("json"), ","); name != "" {
			known[name] = f.Type
		}
	}
	for k, v := range obj {
		t, ok := known[k]
		if !ok {
			// 这些是已有的验证码界面配置。盒子只判断是否需要验证码，不运行页面验证脚本。
			if prefix == "antiCrawlerConfig." {
				switch k {
				case "captchaButton", "captchaDetectType", "captchaDetectValue", "captchaImage", "captchaInput", "captchaScript", "captchaType":
					continue
				}
			}
			out[prefix+k] = true
		} else if child, ok := v.(map[string]any); ok {
			unknownFields(child, t, prefix+k+".", out)
		}
	}
}

type report struct {
	line           string
	fields         map[string]bool
	blocked, valid bool
	err            error
}

func inspect(e entry, data []byte) report {
	r, err := rules.ParseRule(data)
	if err != nil {
		return report{err: err}
	}
	ver := strings.Trim(string(e.Version), "\"")
	if !strings.EqualFold(r.Name, e.Name) || !rulesync.SameVersion(string(r.Version), ver) {
		return report{err: fmt.Errorf("文件与清单不一致，收到 %s v%s", r.Name, r.Version)}
	}
	var obj map[string]any
	if err := json.Unmarshal(data, &obj); err != nil {
		return report{err: err}
	}
	rep := report{fields: map[string]bool{}}
	unknownFields(obj, reflect.TypeOf(*r), "", rep.fields)
	level, ok := rulesync.RequiredAPI(string(r.API))
	rep.blocked = !ok || level > rulesync.MaxAPILevel
	why := "离线校验通过"
	if reason := r.Unsupported(); reason == "captcha" {
		why = "需要验证码"
	} else if reason != "" {
		why = "规则不完整"
	} else if err := engine.ValidateRule(r); err != nil {
		why = err.Error()
		if p, ok := err.(*engine.RuleProblem); ok {
			why += " (" + p.Detail() + ")"
		}
	} else {
		rep.valid = true
		if r.ManualSearch() {
			why += " · 搜索需手机手动验证"
		}
	}
	gate := ""
	if rep.blocked {
		gate = " · 等级拦截"
	}
	rep.line = fmt.Sprintf("%-16s v%-7s API %2d   %s%s", r.Name, ver, level, why, gate)
	return rep
}

func check() error {
	dir := flag.String("dir", "", "离线检查含 index.json 和规则文件的目录，不联网")
	levelFile := flag.String("level-file", "", "离线对照 Kazumi 的 api_endpoints.dart")
	flag.Parse()
	if *levelFile != "" && *dir == "" {
		return fmt.Errorf("-level-file 需配合 -dir")
	}
	fmt.Printf("本地引擎 API %d", rulesync.MaxAPILevel)
	var data []byte
	var err error
	if *dir == "" {
		data, err = fetch(raw + "Kazumi/main/" + rulesync.LevelPath)
	} else if *levelFile != "" {
		data, err = os.ReadFile(*levelFile)
	}
	failed := false
	if *dir != "" && *levelFile == "" {
		fmt.Println(" · 离线模式")
	} else if n := rulesync.ParseLevel(data); n > 0 {
		fmt.Printf(" · Kazumi API %d", n)
		if n > rulesync.MaxAPILevel {
			fmt.Print(" · 请检查上游引擎变更")
		}
		fmt.Println()
	} else {
		if err == nil {
			err = fmt.Errorf("未找到 apiLevel 声明")
		}
		fmt.Printf(" · 上游等级读取失败 %v\n", err)
		failed = true
	}
	load := func(name string) ([]byte, error) {
		if *dir != "" {
			return os.ReadFile(*dir + "/" + name + ".json")
		}
		return fetch(raw + "KazumiRules/main/" + name + ".json")
	}
	idx, err := load("index")
	if err != nil {
		return err
	}
	var entries []entry
	if err := json.Unmarshal(idx, &entries); err != nil || len(entries) == 0 {
		return fmt.Errorf("规则清单为空或格式错误")
	}
	safe := regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$`)
	results := make([]report, len(entries))
	var wg sync.WaitGroup
	slots := make(chan struct{}, 4)
	for i, e := range entries {
		slots <- struct{}{}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			if !safe.MatchString(e.Name) {
				results[i].err = fmt.Errorf("规则名无效")
				return
			}
			content, err := load(e.Name)
			if err != nil {
				results[i].err = err
				return
			}
			results[i] = inspect(e, content)
		}()
	}
	wg.Wait()
	seen := map[string][]string{}
	valid, blocked := 0, 0
	for i, r := range results {
		if r.err != nil {
			fmt.Printf("%q 读取失败 %v\n", entries[i].Name, r.err)
			failed = true
			continue
		}
		fmt.Println(r.line)
		if r.valid {
			valid++
		}
		if r.blocked {
			blocked++
		}
		for field := range r.fields {
			seen[field] = append(seen[field], entries[i].Name)
		}
	}
	fmt.Printf("\n共 %d 条，离线校验通过 %d 条，等级拦截 %d 条。校验不测试实际播放。\n", len(entries), valid, blocked)
	var keys []string
	for key := range seen {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	if len(keys) > 0 {
		fmt.Println("待核对的新字段（不含已知的验证码配置）")
	} else if !failed {
		fmt.Println("未发现待核对的新字段")
	}
	for _, key := range keys {
		fmt.Printf("  %s  %s\n", key, strings.Join(seen[key], "、"))
	}
	if *dir == "" && !history() {
		failed = true
	}
	if failed {
		return fmt.Errorf("部分上游资料无法核对，见上方详情")
	}
	return nil
}

func main() {
	if err := check(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
