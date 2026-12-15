package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"gopkg.in/yaml.v3"
)

//go:embed all:dist
var distFS embed.FS

type Subscription struct {
	ID             string  `json:"id"`
	Name           string  `json:"name"`
	URL            string  `json:"url"`
	UA             string  `json:"ua"`
	IntervalHours  int     `json:"intervalHours,omitempty"`  // proxy-provider auto-update, hours (0 = default 1)
	Exclude        *string `json:"exclude,omitempty"`        // comma-separated keywords to drop; nil = built-in defaults, "" = exclude nothing
	Prefix         string  `json:"prefix,omitempty"`         // optional node-name prefix
	HealthCheck    *bool   `json:"healthCheck,omitempty"`    // nil = on
	HealthInterval int     `json:"healthInterval,omitempty"` // seconds, 0 = 300
	MergeRules     *bool   `json:"mergeRules,omitempty"`     // merge subscription's own rules; nil = on
}

func (s Subscription) mergeRulesOn() bool { return s.MergeRules == nil || *s.MergeRules }

// traffic/expiry from the subscription-userinfo response header
type SubInfo struct {
	Upload   int64 `json:"upload"`
	Download int64 `json:"download"`
	Total    int64 `json:"total"`
	Expire   int64 `json:"expire"` // unix seconds, 0 = unknown
	Updated  int64 `json:"updated"`
}

type Target struct {
	Type   string `json:"type"` // group | sub | region | node | direct
	Group  string `json:"group,omitempty"`
	SubID  string `json:"subId,omitempty"`
	Region string `json:"region,omitempty"`
	Node   string `json:"node,omitempty"`
}

type SiteRule struct {
	ID      string   `json:"id"`
	Domain  string   `json:"domain"`
	Target  Target   `json:"target"`
	Name    string   `json:"name,omitempty"`    // display name; UI falls back to Domain
	Icon    string   `json:"icon,omitempty"`    // emoji or image URL
	Domains []string `json:"domains,omitempty"` // extra domains (preset apps cover several)
	AppID   string   `json:"appId,omitempty"`   // preset common-app id; absent = manual rule
}

type TemplateOpts struct {
	AI       bool  `json:"ai"`
	Media    bool  `json:"media"`
	CNDirect bool  `json:"cnDirect"`
	Telegram bool  `json:"telegram"`
	GitHub   bool  `json:"github"`
	X        *bool `json:"x,omitempty"` // nil = on (when chain node configured)
}

// custom chained nodes (e.g. residential socks5 that must dial through another
// proxy, unreachable directly). Stored in data/chains.json (0600); credentials
// never leave this machine except into the generated OpenClash config, and are
// masked in API/preview output.
type ChainNode struct {
	ID        string `json:"id"`
	Enabled   bool   `json:"enabled"`
	Name      string `json:"name"` // node name, e.g. chain-node-1
	Type      string `json:"type"` // socks5 | http
	Server    string `json:"server"`
	Port      int    `json:"port"`
	Username  string `json:"username,omitempty"`
	Password  string `json:"password,omitempty"`
	Group     string `json:"group"` // exit select group holding only this node
	Front     Target `json:"front"` // dialer-proxy target: all|group|sub|region|node|direct
	FrontInit bool   `json:"frontInit,omitempty"`
}

func (c ChainNode) on() bool {
	return c.Enabled && c.Name != "" && c.Server != "" && c.Port > 0
}
func (c ChainNode) groupName() string {
	if c.Group != "" {
		return c.Group
	}
	return c.Name
}

// manual front group (all subscription nodes) for Front.Type == "all"
func (c ChainNode) frontGroupName() string { return c.groupName() + "前置" }

type Config struct {
	Subscriptions []Subscription `json:"subscriptions"`
	Rules         []SiteRule     `json:"rules"`
	Template      TemplateOpts   `json:"template"`
}

type Node struct {
	Name   string `json:"name"`
	Type   string `json:"type"`
	Region string `json:"region"`
}

var (
	cfgMu    sync.Mutex
	cfg      Config
	chains   []ChainNode
	dataDir  string
	selfBase string // http://localhost:3002
)

func chainsPath() string { return filepath.Join(dataDir, "chains.json") }

func loadChains() {
	b, err := os.ReadFile(chainsPath())
	if err == nil {
		_ = json.Unmarshal(b, &chains)
	}
	if chains == nil {
		chains = []ChainNode{}
	}
}

func saveChains() error {
	b, _ := json.MarshalIndent(chains, "", "  ")
	tmp := chainsPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, chainsPath())
}

// chain node as shown to the frontend: password never echoed
func publicChain(c ChainNode) map[string]any {
	return map[string]any{
		"id": c.ID, "enabled": c.Enabled, "name": c.Name, "type": c.Type,
		"server": c.Server, "port": c.Port, "username": c.Username,
		"hasPassword": c.Password != "", "group": c.groupName(),
		"front": c.Front, "configured": c.on(),
	}
}

func publicChains() []map[string]any {
	out := []map[string]any{}
	for _, c := range chains {
		out = append(out, publicChain(c))
	}
	return out
}

func activeChains() []ChainNode {
	var out []ChainNode
	for _, c := range chains {
		if c.on() {
			out = append(out, c)
		}
	}
	return out
}

func cfgPath() string { return filepath.Join(dataDir, "config.json") }

func loadCfg() {
	b, err := os.ReadFile(cfgPath())
	if err == nil {
		_ = json.Unmarshal(b, &cfg)
	}
	if cfg.Subscriptions == nil {
		cfg.Subscriptions = []Subscription{}
	}
	if cfg.Rules == nil {
		cfg.Rules = []SiteRule{}
	}
}

func saveCfg() error {
	b, _ := json.MarshalIndent(cfg, "", "  ")
	tmp := cfgPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, cfgPath())
}

func newID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// mask subscription URLs in API responses
func publicCfg() Config {
	out := cfg
	out.Subscriptions = make([]Subscription, len(cfg.Subscriptions))
	for i, s := range cfg.Subscriptions {
		s.URL = maskURL(s.URL)
		out.Subscriptions[i] = s
	}
	return out
}

func maskURL(u string) string {
	if i := strings.Index(u, "://"); i >= 0 {
		rest := u[i+3:]
		if j := strings.Index(rest, "/"); j >= 0 {
			return u[:i+3] + rest[:j] + "/***"
		}
	}
	return "***"
}

var regionPatterns = []struct {
	Name string
	Re   *regexp.Regexp
}{
	{"香港", regexp.MustCompile(`香港|HK|Hong\s?Kong`)},
	{"台湾", regexp.MustCompile(`台湾|台灣|TW|Taiwan`)},
	{"新加坡", regexp.MustCompile(`新加坡|SG|Singapore`)},
	{"日本", regexp.MustCompile(`日本|JP|Japan|东京|大阪`)},
	{"美国", regexp.MustCompile(`美国|US|United States|洛杉矶|纽约|硅谷`)},
	{"韩国", regexp.MustCompile(`韩国|KR|Korea|首尔`)},
	{"英国", regexp.MustCompile(`英国|UK|London|伦敦`)},
	{"德国", regexp.MustCompile(`德国|DE|Germany|法兰克福`)},
	{"加拿大", regexp.MustCompile(`加拿大|CA|Canada`)},
	{"澳大利亚", regexp.MustCompile(`澳大利亚|澳洲|AU|Australia|悉尼`)},
}

func regionOf(name string) string {
	for _, r := range regionPatterns {
		if r.Re.MatchString(name) {
			return r.Name
		}
	}
	return "其他"
}

func regionFilter(region string) string {
	for _, r := range regionPatterns {
		if r.Name == region {
			return r.Re.String()
		}
	}
	return regexp.QuoteMeta(region)
}

var excludeRe = regexp.MustCompile(`(?i)发布页|官网|剩余流量|到期|订阅|Traffic|Expire|重置`)

const defaultExclude = "发布页,官网,剩余流量,到期,订阅,Traffic,Expire,重置"

// user-editable exclude keywords (comma/space separated, plain substrings)
func excludeFor(sub Subscription) *regexp.Regexp {
	if sub.Exclude == nil {
		return excludeRe
	}
	var parts []string
	for _, k := range strings.FieldsFunc(*sub.Exclude, func(r rune) bool {
		return r == ',' || r == '，' || r == ';' || r == '；' || r == ' ' || r == '\t' || r == '\n'
	}) {
		if k = strings.TrimSpace(k); k != "" {
			parts = append(parts, regexp.QuoteMeta(k))
		}
	}
	if len(parts) == 0 {
		return nil // user cleared the list: exclude nothing
	}
	re, err := regexp.Compile("(?i)" + strings.Join(parts, "|"))
	if err != nil {
		return excludeRe
	}
	return re
}

func parseSubInfo(h string) *SubInfo {
	if h == "" {
		return nil
	}
	info := &SubInfo{Updated: time.Now().Unix()}
	for _, kv := range strings.Split(h, ";") {
		f := strings.SplitN(strings.TrimSpace(kv), "=", 2)
		if len(f) != 2 {
			continue
		}
		var v int64
		_, _ = fmt.Sscan(f[1], &v)
		switch strings.TrimSpace(f[0]) {
		case "upload":
			info.Upload = v
		case "download":
			info.Download = v
		case "total":
			info.Total = v
		case "expire":
			info.Expire = v
		}
	}
	if info.Total == 0 && info.Expire == 0 {
		return nil
	}
	return info
}

// last seen traffic info per subscription, persisted so cards show it instantly
var (
	subInfoMu sync.Mutex
	subInfos  = map[string]*SubInfo{}
)

func loadSubInfos() {
	b, err := os.ReadFile(filepath.Join(dataDir, "subinfo.json"))
	if err == nil {
		_ = json.Unmarshal(b, &subInfos)
	}
}

func rememberSubInfo(id string, info *SubInfo) {
	if id == "" || info == nil {
		return
	}
	subInfoMu.Lock()
	defer subInfoMu.Unlock()
	subInfos[id] = info
	b, _ := json.Marshal(subInfos)
	_ = os.WriteFile(filepath.Join(dataDir, "subinfo.json"), b, 0o600)
}

// proxy-server-nameserver from each subscription's own dns section.
// Some airports (anytls nodes especially) only resolve node server domains
// correctly via their own DoH; plain domestic DNS returns unreachable IPs.
var (
	subDNSMu sync.Mutex
	subDNS   = map[string][]string{}
)

func loadSubDNS() {
	b, err := os.ReadFile(filepath.Join(dataDir, "subdns.json"))
	if err == nil {
		_ = json.Unmarshal(b, &subDNS)
	}
}

func rememberSubDNS(id string, servers []string) {
	if id == "" || len(servers) == 0 {
		return
	}
	subDNSMu.Lock()
	defer subDNSMu.Unlock()
	subDNS[id] = servers
	b, _ := json.Marshal(subDNS)
	_ = os.WriteFile(filepath.Join(dataDir, "subdns.json"), b, 0o600)
}

// merged proxy-server-nameserver. Generic domestic resolvers are dropped
// when a subscription provides its own DoH: mihomo races all servers and
// the fast generic answer (few, unreachable IPs for anytls nodes) wins
// over the airport DoH answer (full IP list).
func proxyServerNameservers() []string {
	subDNSMu.Lock()
	defer subDNSMu.Unlock()
	generic := map[string]bool{
		"223.5.5.5": true, "223.6.6.6": true, "119.29.29.29": true, "114.114.114.114": true,
		"https://dns.alidns.com/dns-query": true, "https://doh.pub/dns-query": true,
		"https://223.5.5.5/dns-query": true, "https://223.6.6.6/dns-query": true,
	}
	seen := map[string]bool{}
	var out []string
	for _, s := range cfg.Subscriptions {
		for _, srv := range subDNS[s.ID] {
			if srv != "" && !generic[srv] && !seen[srv] {
				seen[srv] = true
				out = append(out, srv)
			}
		}
	}
	if len(out) == 0 {
		out = []string{"223.5.5.5", "119.29.29.29"}
	}
	return out
}

// rules from each subscription's own rules section, cached on fetch.
// Airports ship thousands of ACL4SSR-style rules; the panel merges them
// (group names remapped) between user rules and the template fallback.
var (
	subRulesMu sync.Mutex
	subRules   = map[string][]string{}
)

func loadSubRules() {
	b, err := os.ReadFile(filepath.Join(dataDir, "subrules.json"))
	if err == nil {
		_ = json.Unmarshal(b, &subRules)
	}
}

func rememberSubRules(id string, rules []string) {
	if id == "" || len(rules) == 0 {
		return
	}
	subRulesMu.Lock()
	defer subRulesMu.Unlock()
	subRules[id] = rules
	b, _ := json.Marshal(subRules)
	_ = os.WriteFile(filepath.Join(dataDir, "subrules.json"), b, 0o600)
}

func cachedSubRuleCount(id string) int {
	subRulesMu.Lock()
	defer subRulesMu.Unlock()
	return len(subRules[id])
}

// strip emoji/symbols/spaces from a subscription group name for mapping,
// e.g. "🚀 节点选择" / "🚀节点选择" -> "节点选择"
func groupKey(name string) string {
	var b strings.Builder
	for _, r := range name {
		if (r >= 0x4e00 && r <= 0x9fff) || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '+' {
			b.WriteRune(r)
		}
	}
	return strings.ToLower(b.String())
}

// map a subscription rule target to a panel group. Unknown groups fall
// back to the default proxy group (counted in unmapped for the log).
func mapSubTarget(target string, sub Subscription, unmapped map[string]int) string {
	key := groupKey(target)
	switch {
	case target == "DIRECT" || key == "direct":
		return "DIRECT"
	case target == "REJECT" || key == "reject" || strings.Contains(key, "广告") || strings.Contains(key, "拦截"):
		return "REJECT"
	case strings.Contains(key, "自动选择") || strings.Contains(key, "自动测速") || key == "urltest" || key == "fallback":
		return "📦 " + sub.Name
	case strings.Contains(key, "节点选择") || strings.Contains(key, "手动") || key == "代理" || strings.Contains(key, "默认代理"):
		return "🚀 默认代理"
	case strings.Contains(key, "国内直连") || strings.Contains(key, "国内媒体") || strings.Contains(key, "哔哩") || key == "直连" || key == "国内":
		return "🎯 国内直连"
	case strings.Contains(key, "漏网之鱼") || strings.Contains(key, "兜底"):
		return "🐟 漏网之鱼"
	case strings.Contains(key, "ai"):
		return "🤖 AI"
	case strings.Contains(key, "媒体") || strings.Contains(key, "netflix") || strings.Contains(key, "disney") ||
		strings.Contains(key, "youtube") || strings.Contains(key, "emby") || strings.Contains(key, "巴哈姆特") ||
		strings.Contains(key, "流媒体") || strings.Contains(key, "视频"):
		// 国内媒体 handled above; the rest is foreign streaming
		return "🎬 流媒体"
	case strings.Contains(key, "微软") || strings.Contains(key, "苹果") || strings.Contains(key, "谷歌") ||
		strings.Contains(key, "游戏") || strings.Contains(key, "telegram") || strings.Contains(key, "github"):
		return "🚀 默认代理"
	default:
		unmapped[target]++
		return "🚀 默认代理"
	}
}

var subRuleTypes = map[string]bool{
	"DOMAIN": true, "DOMAIN-SUFFIX": true, "DOMAIN-KEYWORD": true, "DOMAIN-REGEX": true,
	"IP-CIDR": true, "IP-CIDR6": true, "IP-SUFFIX": true, "SRC-IP-CIDR": true,
	"GEOIP": true, "GEOSITE": true, "PROCESS-NAME": true, "PROCESS-PATH": true,
	"DST-PORT": true, "SRC-PORT": true, "NETWORK": true, "IN-TYPE": true,
	"AND": true, "OR": true, "NOT": true,
}

// parse one subscription rule string into (dedupe key, target, rebuild fn).
// Logical rules (AND/OR/NOT) carry commas inside ((...),(...)), so the
// target is whatever follows the closing ")),".
func parseSubRule(raw string) (key, target string, rebuild func(string) string, ok bool) {
	raw = strings.TrimSpace(raw)
	i := strings.Index(raw, ",")
	if i < 0 {
		return "", "", nil, false
	}
	typ := strings.ToUpper(raw[:i])
	if !subRuleTypes[typ] {
		return "", "", nil, false // MATCH/RULE-SET/SUB-RULE/unknown: panel handles its own
	}
	if typ == "AND" || typ == "OR" || typ == "NOT" {
		j := strings.Index(raw, ")),")
		if j < 0 {
			return "", "", nil, false
		}
		head := raw[:j+2] // AND,((...),(...))
		rest := strings.Split(raw[j+3:], ",")
		if len(rest) == 0 || rest[0] == "" {
			return "", "", nil, false
		}
		opts := ""
		if len(rest) > 1 {
			opts = "," + strings.Join(rest[1:], ",")
		}
		return strings.ToLower(head), rest[0], func(t string) string { return head + "," + t + opts }, true
	}
	parts := strings.Split(raw, ",")
	if len(parts) < 3 || parts[1] == "" || parts[2] == "" {
		return "", "", nil, false
	}
	opts := ""
	if len(parts) > 3 {
		opts = "," + strings.Join(parts[3:], ",")
	}
	head := typ + "," + parts[1]
	return strings.ToLower(head), parts[2], func(t string) string { return head + "," + t + opts }, true
}

// merged subscription rules in subscription order, deduped by type+payload
// (first wins; seen is seeded with the panel rules already emitted).
// Returns the rules plus whether the AI / media groups must exist.
func mergedSubRules(seen map[string]bool) (out []string, needAI, needMedia bool) {
	return mergedSubRulesFor(cfg.Subscriptions, seen)
}

func mergedSubRulesFor(subs []Subscription, seen map[string]bool) (out []string, needAI, needMedia bool) {
	subRulesMu.Lock()
	defer subRulesMu.Unlock()
	unmapped := map[string]int{}
	for _, s := range subs {
		if !s.mergeRulesOn() {
			continue
		}
		for _, raw := range subRules[s.ID] {
			key, target, rebuild, ok := parseSubRule(raw)
			if !ok || seen[key] {
				continue
			}
			seen[key] = true
			mapped := mapSubTarget(target, s, unmapped)
			if mapped == "🤖 AI" {
				needAI = true
			}
			if mapped == "🎬 流媒体" {
				needMedia = true
			}
			out = append(out, rebuild(mapped))
		}
	}
	if len(unmapped) > 0 {
		var names []string
		for n, c := range unmapped {
			names = append(names, fmt.Sprintf("%s×%d", n, c))
		}
		sort.Strings(names)
		log.Printf("sub rules: unmapped groups -> 🚀 默认代理: %s", strings.Join(names, ", "))
	}
	return out, needAI, needMedia
}

// In-memory subscription cache: opening the panel / listing nodes /
// applying must NOT hit the airport every time. Only an explicit manual
// refresh (or a cache older than subCacheTTL) pulls the subscription.
const subCacheTTL = 30 * time.Minute

type subCacheEntry struct {
	fingerprint string // URL+UA+exclude+prefix; config edits invalidate
	proxies     []map[string]any
	nodes       []Node
	info        *SubInfo
	at          time.Time
}

var (
	subCacheMu  sync.Mutex
	subCache    = map[string]*subCacheEntry{}
	subInflight = map[string]*subFetchCall{}
)

// one in-flight airport pull per subscription: opening the panel,
// mihomo's provider update and apply can all land at once on a cold
// cache, and they must share a single pull instead of each hitting
// the airport.
type subFetchCall struct {
	fp      string
	done    chan struct{}
	proxies []map[string]any
	nodes   []Node
	info    *SubInfo
	err     error
}

// subFetchedAt is when the cached subscription was last pulled from
// the airport (zero if never), for display on the subscription card.
func subFetchedAt(id string) time.Time {
	subCacheMu.Lock()
	defer subCacheMu.Unlock()
	if e := subCache[id]; e != nil {
		return e.at
	}
	return time.Time{}
}

func subFingerprint(s Subscription) string {
	ex := "<nil>"
	if s.Exclude != nil {
		ex = *s.Exclude
	}
	return s.URL + "\x00" + s.UA + "\x00" + ex + "\x00" + s.Prefix
}

// fetchProxies returns cached data when fresh; force=true pulls from
// the airport (joining an identical pull already in flight) and
// refreshes the cache. A failed non-forced pull falls back to the
// stale cache when there is one, so a flaky airport does not blank
// the node list or break the provider; a failed forced pull still
// reports the error so manual refresh never fakes success.
func fetchProxies(sub Subscription, force bool) ([]map[string]any, []Node, *SubInfo, error) {
	fp := subFingerprint(sub)
	if sub.ID == "" {
		return fetchProxiesFresh(sub)
	}
	subCacheMu.Lock()
	stale := subCache[sub.ID]
	if stale != nil && stale.fingerprint != fp {
		stale = nil
	}
	if !force && stale != nil && time.Since(stale.at) < subCacheTTL {
		subCacheMu.Unlock()
		return stale.proxies, stale.nodes, stale.info, nil
	}
	if call := subInflight[sub.ID]; call != nil && call.fp == fp {
		subCacheMu.Unlock()
		<-call.done
		if call.err == nil {
			return call.proxies, call.nodes, call.info, nil
		}
		if !force && stale != nil {
			return stale.proxies, stale.nodes, stale.info, nil
		}
		return nil, nil, nil, call.err
	}
	call := &subFetchCall{fp: fp, done: make(chan struct{})}
	subInflight[sub.ID] = call
	subCacheMu.Unlock()

	call.proxies, call.nodes, call.info, call.err = fetchProxiesFresh(sub)

	subCacheMu.Lock()
	if call.err == nil {
		subCache[sub.ID] = &subCacheEntry{fingerprint: fp, proxies: call.proxies, nodes: call.nodes, info: call.info, at: time.Now()}
	}
	if subInflight[sub.ID] == call {
		delete(subInflight, sub.ID)
	}
	close(call.done)
	subCacheMu.Unlock()

	if call.err != nil {
		if !force && stale != nil {
			log.Printf("sub %s pull failed, serving stale cache from %s", sub.Name, stale.at.Format("15:04:05"))
			return stale.proxies, stale.nodes, stale.info, nil
		}
		return nil, nil, nil, call.err
	}
	return call.proxies, call.nodes, call.info, nil
}

// fetch subscription from the airport and return proxies as generic maps
// + node list + traffic info. Callers should go through fetchProxies.
func fetchProxiesFresh(sub Subscription) ([]map[string]any, []Node, *SubInfo, error) {
	req, err := http.NewRequest("GET", sub.URL, nil)
	if err != nil {
		return nil, nil, nil, err
	}
	ua := sub.UA
	if ua == "" {
		ua = "clash.meta"
	}
	req.Header.Set("User-Agent", ua)
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, nil, nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, nil, nil, fmt.Errorf("订阅拉取失败 HTTP %d", resp.StatusCode)
	}
	info := parseSubInfo(resp.Header.Get("subscription-userinfo"))
	body, err := io.ReadAll(io.LimitReader(resp.Body, 20<<20))
	if err != nil {
		return nil, nil, nil, err
	}
	var doc struct {
		Proxies []map[string]any `yaml:"proxies"`
		Rules   []string         `yaml:"rules"`
		DNS     struct {
			ProxyServerNameserver []string `yaml:"proxy-server-nameserver"`
		} `yaml:"dns"`
	}
	if err := yaml.Unmarshal(body, &doc); err != nil || len(doc.Proxies) == 0 {
		return nil, nil, nil, fmt.Errorf("无法解析订阅（需要 Clash YAML 格式）")
	}
	rememberSubDNS(sub.ID, doc.DNS.ProxyServerNameserver)
	rememberSubRules(sub.ID, doc.Rules)
	exRe := excludeFor(sub)
	var proxies []map[string]any
	var nodes []Node
	seen := map[string]int{}
	for _, p := range doc.Proxies {
		name, _ := p["name"].(string)
		if name == "" || (exRe != nil && exRe.MatchString(name)) {
			continue
		}
		typ, _ := p["type"].(string)
		region := regionOf(name)
		if sub.Prefix != "" {
			name = sub.Prefix + name
		}
		if n := seen[name]; n > 0 { // dedupe identical names within a subscription
			seen[name] = n + 1
			name = fmt.Sprintf("%s #%d", name, n+1)
		} else {
			seen[name] = 1
		}
		p["name"] = name
		proxies = append(proxies, p)
		nodes = append(nodes, Node{Name: name, Type: typ, Region: region})
	}
	sort.Slice(nodes, func(i, j int) bool { return nodes[i].Name < nodes[j].Name })
	rememberSubInfo(sub.ID, info)
	return proxies, nodes, info, nil
}

func subByID(id string) *Subscription {
	for i := range cfg.Subscriptions {
		if cfg.Subscriptions[i].ID == id {
			return &cfg.Subscriptions[i]
		}
	}
	return nil
}

func subByIDIn(subs []Subscription, id string) *Subscription {
	for i := range subs {
		if subs[i].ID == id {
			return &subs[i]
		}
	}
	return nil
}

// group name for a target; registers extra groups as needed
func targetGroup(t Target, extra map[string]map[string]any) string {
	return targetGroupFor(t, extra, cfg.Subscriptions)
}

func targetGroupFor(t Target, extra map[string]map[string]any, subs []Subscription) string {
	switch t.Type {
	case "direct":
		return "DIRECT"
	case "group":
		return t.Group
	case "sub":
		if s := subByIDIn(subs, t.SubID); s != nil {
			return "📦 " + s.Name
		}
	case "region":
		if s := subByIDIn(subs, t.SubID); s != nil {
			name := "📦 " + s.Name + "-" + t.Region
			extra[name] = map[string]any{
				"name": name, "type": "url-test", "use": []string{"sub-" + s.ID},
				"filter": regionFilter(t.Region),
				"url":    "http://www.gstatic.com/generate_204", "interval": 300, "tolerance": 50,
			}
			return name
		}
	case "node":
		if s := subByIDIn(subs, t.SubID); s != nil {
			name := "📌 " + s.Name + " · " + t.Node
			extra[name] = map[string]any{
				"name": name, "type": "select", "use": []string{"sub-" + s.ID},
				"filter": "^" + regexp.QuoteMeta(t.Node) + "$",
			}
			return name
		}
	}
	return "🚀 默认代理"
}

func generateYAML(maskSecrets bool) (string, error) {
	if len(cfg.Subscriptions) == 0 {
		return "", fmt.Errorf("还没有订阅")
	}
	providers := map[string]any{}
	var subGroupNames []string
	var groups []map[string]any
	for _, s := range cfg.Subscriptions {
		interval := s.IntervalHours * 3600
		if interval <= 0 {
			interval = 3600
		}
		healthOn := s.HealthCheck == nil || *s.HealthCheck
		healthInterval := s.HealthInterval
		if healthInterval <= 0 {
			healthInterval = 300
		}
		providers["sub-"+s.ID] = map[string]any{
			"type": "http", "url": selfBase + "/provider/" + s.ID + ".yaml",
			"interval": interval, "path": "./proxy_provider/sub-" + s.ID + ".yaml",
			"health-check": map[string]any{"enable": healthOn, "url": "http://www.gstatic.com/generate_204", "interval": healthInterval, "lazy": false},
		}
		gname := "📦 " + s.Name
		subGroupNames = append(subGroupNames, gname)
		groups = append(groups, map[string]any{
			"name": gname, "type": "url-test", "use": []string{"sub-" + s.ID},
			"url": "http://www.gstatic.com/generate_204", "interval": 300, "tolerance": 50,
		})
	}
	extra := map[string]map[string]any{}
	var rules []string
	// site rules first (manual + configured common apps): they win over
	// merged subscription rules below via the seenRules dedup
	for _, r := range cfg.Rules {
		for _, raw := range append([]string{r.Domain}, r.Domains...) {
			d := strings.TrimSpace(strings.ToLower(raw))
			d = strings.TrimPrefix(d, "https://")
			d = strings.TrimPrefix(d, "http://")
			if d == "" {
				continue
			}
			// CIDR input (e.g. 1.2.3.0/24) must be checked before stripping any path
			if _, ipnet, err := net.ParseCIDR(d); err == nil {
				kind := "IP-CIDR"
				if ipnet.IP.To4() == nil {
					kind = "IP-CIDR6"
				}
				rules = append(rules, kind+","+ipnet.String()+","+targetGroup(r.Target, extra)+",no-resolve")
				continue
			}
			d = strings.Split(d, "/")[0]
			if ip := net.ParseIP(d); ip != nil {
				if ip.To4() != nil {
					rules = append(rules, "IP-CIDR,"+d+"/32,"+targetGroup(r.Target, extra)+",no-resolve")
				} else {
					rules = append(rules, "IP-CIDR6,"+d+"/128,"+targetGroup(r.Target, extra)+",no-resolve")
				}
				continue
			}
			rules = append(rules, "DOMAIN-SUFFIX,"+d+","+targetGroup(r.Target, extra))
		}
	}
	// X platform via the first chained proxy node, before the default split
	if cfg.Template.X == nil || *cfg.Template.X {
		if chains := activeChains(); len(chains) > 0 {
			g := chains[0].groupName()
			for _, d := range []string{"x.com", "twitter.com", "twimg.com", "t.co"} {
				rules = append(rules, "DOMAIN-SUFFIX,"+d+","+g)
			}
		}
	}
	// tailscale always direct
	rules = append(rules,
		"DOMAIN-SUFFIX,tailscale.com,DIRECT",
		"DOMAIN-SUFFIX,tailscale.io,DIRECT",
		"IP-CIDR,100.64.0.0/10,DIRECT,no-resolve",
	)
	// subscription rules next: user rules and X above win, template
	// GEOSITE/GEOIP/MATCH below stays as the fallback
	seenRules := map[string]bool{}
	deduped := rules[:0]
	for _, r := range rules {
		if key, _, _, ok := parseSubRule(r); ok {
			if seenRules[key] {
				continue
			}
			seenRules[key] = true
		}
		deduped = append(deduped, r)
	}
	rules = deduped
	subMerged, needAI, needMedia := mergedSubRules(seenRules)
	rules = append(rules, subMerged...)
	// all-subs HK group
	var allProviders []string
	for _, s := range cfg.Subscriptions {
		allProviders = append(allProviders, "sub-"+s.ID)
	}
	hkGroup := map[string]any{
		"name": "🇭🇰 香港", "type": "url-test", "use": allProviders,
		"filter": regionFilter("香港"),
		"url":    "http://www.gstatic.com/generate_204", "interval": 300, "tolerance": 50,
	}
	defaultProxies := append([]string{"🇭🇰 香港"}, subGroupNames...)
	for _, c := range activeChains() {
		defaultProxies = append(defaultProxies, c.groupName())
	}
	defaultProxies = append(defaultProxies, "DIRECT")
	aiProxies := append([]string{"🇭🇰 香港"}, subGroupNames...)
	mediaProxies := append([]string{"🚀 默认代理"}, subGroupNames...)

	head := []map[string]any{
		{"name": "🚀 默认代理", "type": "select", "proxies": defaultProxies},
	}
	groups = append(head, groups...)
	groups = append(groups, hkGroup)
	for _, c := range activeChains() {
		if c.Front.Type == "all" {
			// manual front group: every subscription node, user picks the hop
			groups = append(groups,
				map[string]any{"name": c.frontGroupName(), "type": "select", "use": allProviders})
		}
		groups = append(groups,
			map[string]any{"name": c.groupName(), "type": "select", "proxies": []string{c.Name}})
	}
	// pre-register chain front groups (region/node hops) so they join extra
	for _, c := range activeChains() {
		if c.Front.Type != "all" && c.Front.Type != "direct" && c.Front.Type != "" {
			targetGroup(c.Front, extra)
		}
	}
	// extra groups sorted by name for stability
	var extraNames []string
	for n := range extra {
		extraNames = append(extraNames, n)
	}
	sort.Strings(extraNames)
	for _, n := range extraNames {
		groups = append(groups, extra[n])
	}
	if cfg.Template.AI || needAI {
		groups = append(groups, map[string]any{"name": "🤖 AI", "type": "select", "proxies": aiProxies})
		if cfg.Template.AI {
			rules = append(rules, "GEOSITE,openai,🤖 AI", "GEOSITE,anthropic,🤖 AI", "GEOSITE,google-gemini,🤖 AI")
		}
	}
	if cfg.Template.Media || needMedia {
		groups = append(groups, map[string]any{"name": "🎬 流媒体", "type": "select", "proxies": mediaProxies})
		if cfg.Template.Media {
			rules = append(rules, "GEOSITE,youtube,🎬 流媒体", "GEOSITE,netflix,🎬 流媒体", "GEOSITE,disney,🎬 流媒体")
		}
	}
	if cfg.Template.Telegram {
		rules = append(rules, "GEOSITE,telegram,🚀 默认代理")
	}
	if cfg.Template.GitHub {
		rules = append(rules, "GEOSITE,github,🚀 默认代理")
	}
	groups = append(groups,
		map[string]any{"name": "🎯 国内直连", "type": "select", "proxies": []string{"DIRECT", "🚀 默认代理"}},
		map[string]any{"name": "🐟 漏网之鱼", "type": "select", "proxies": []string{"🚀 默认代理", "DIRECT"}},
	)
	if cfg.Template.CNDirect {
		rules = append(rules, "GEOSITE,cn,🎯 国内直连", "GEOIP,cn,🎯 国内直连,no-resolve")
	}
	rules = append(rules, "MATCH,🐟 漏网之鱼")

	doc := map[string]any{
		"mixed-port":          7893,
		"allow-lan":           true,
		"mode":                "rule",
		"log-level":           "info",
		"ipv6":                false,
		"unified-delay":       true,
		"tcp-concurrent":      true,
		"external-controller": "0.0.0.0:9090",
		"dns": map[string]any{
			"enable": true, "ipv6": false, "enhanced-mode": "fake-ip",
			"fake-ip-range": "198.18.0.1/16", "listen": "0.0.0.0:7874",
			// false like the airports' own configs: with true, the
			// proxy-server-nameserver DoH queries themselves get routed
			// through proxy nodes and node domains resolve to dead IPs
			"respect-rules":           false,
			"default-nameserver":      []string{"223.5.5.5", "119.29.29.29", "114.114.114.114"},
			"proxy-server-nameserver": proxyServerNameservers(),
			"nameserver":              []string{"https://dns.alidns.com/dns-query", "https://doh.pub/dns-query", "223.5.5.5", "119.29.29.29"},
			"fake-ip-filter":          []string{"*.lan", "*.local", "ntp.*", "+.pool.ntp.org", "+.tailscale.com", "+.tailscale.io"},
		},
		"proxy-providers": providers,
		"proxy-groups":    groups,
		"rules":           rules,
	}
	if act := activeChains(); len(act) > 0 {
		var proxies []map[string]any
		for _, c := range act {
			server, username, password := c.Server, c.Username, c.Password
			if maskSecrets {
				server, username, password = "***", "***", "***"
			}
			typ := c.Type
			if typ == "" {
				typ = "socks5"
			}
			node := map[string]any{
				"name": c.Name, "type": typ, "server": server, "port": c.Port,
			}
			if username != "" {
				node["username"] = username
			}
			if password != "" {
				node["password"] = password
			}
			// dialer-proxy: the hop this node is reached through
			switch c.Front.Type {
			case "all":
				node["dialer-proxy"] = c.frontGroupName()
			case "direct", "":
				// no front hop
			default:
				node["dialer-proxy"] = targetGroup(c.Front, extra)
			}
			proxies = append(proxies, node)
		}
		doc["proxies"] = proxies
	}
	out, err := yaml.Marshal(doc)
	if err != nil {
		return "", err
	}
	return "# generated by clash-panel\n" + string(out), nil
}

// openclashContainer is the Docker container running OpenClash/mihomo.
func openclashContainer() string {
	if v := os.Getenv("OPENCLASH_CONTAINER"); v != "" {
		return v
	}
	return "openclash"
}

// docker exec via unix socket
func dockerExec(container string, cmd []string, stdin []byte) (string, error) {
	sock := os.Getenv("DOCKER_SOCK")
	if sock == "" {
		sock = "/var/run/docker.sock"
	}
	transport := &http.Transport{
		DialContext: func(_ context.Context, _, _ string) (net.Conn, error) {
			return net.Dial("unix", sock)
		},
	}
	client := &http.Client{Transport: transport, Timeout: 120 * time.Second}
	createBody, _ := json.Marshal(map[string]any{
		"AttachStdin": stdin != nil, "AttachStdout": true, "AttachStderr": true, "Cmd": cmd,
	})
	resp, err := client.Post("http://docker/containers/"+container+"/exec", "application/json", bytes.NewReader(createBody))
	if err != nil {
		return "", err
	}
	var created struct{ ID string }
	_ = json.NewDecoder(resp.Body).Decode(&created)
	resp.Body.Close()
	if created.ID == "" {
		return "", fmt.Errorf("docker exec create failed")
	}
	startBody, _ := json.Marshal(map[string]any{"Detach": false, "Tty": false})
	req, _ := http.NewRequest("POST", "http://docker/exec/"+created.ID+"/start", bytes.NewReader(startBody))
	req.Header.Set("Content-Type", "application/json")
	// hijack needed for stdin; use raw dial
	conn, err := net.Dial("unix", sock)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(120 * time.Second))
	var buf bytes.Buffer
	buf.WriteString("POST /exec/" + created.ID + "/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\n")
	if stdin != nil {
		buf.WriteString("Connection: Upgrade\r\nUpgrade: tcp\r\n")
	}
	fmt.Fprintf(&buf, "Content-Length: %d\r\n\r\n", len(startBody))
	buf.Write(startBody)
	if _, err := conn.Write(buf.Bytes()); err != nil {
		return "", err
	}
	// read headers
	br := make([]byte, 8192)
	var raw []byte
	headerEnd := -1
	for headerEnd < 0 {
		n, err := conn.Read(br)
		if n > 0 {
			raw = append(raw, br[:n]...)
			if i := bytes.Index(raw, []byte("\r\n\r\n")); i >= 0 {
				headerEnd = i + 4
			}
		}
		if err != nil {
			break
		}
	}
	if stdin != nil {
		_, _ = conn.Write(stdin)
		if tc, ok := conn.(*net.UnixConn); ok {
			_ = tc.CloseWrite()
		}
	}
	rest, _ := io.ReadAll(conn)
	raw = append(raw, rest...)
	if headerEnd > 0 && headerEnd <= len(raw) {
		raw = raw[headerEnd:]
	}
	// strip docker multiplexed stream headers (8 bytes per frame)
	var out bytes.Buffer
	for len(raw) >= 8 {
		size := int(raw[4])<<24 | int(raw[5])<<16 | int(raw[6])<<8 | int(raw[7])
		if size < 0 || 8+size > len(raw) {
			break
		}
		out.Write(raw[8 : 8+size])
		raw = raw[8+size:]
	}
	if out.Len() == 0 {
		out.Write(raw)
	}
	// exit code
	resp2, err := client.Get("http://docker/exec/" + created.ID + "/json")
	if err == nil {
		var info struct{ ExitCode int }
		_ = json.NewDecoder(resp2.Body).Decode(&info)
		resp2.Body.Close()
		if info.ExitCode != 0 {
			return out.String(), fmt.Errorf("exit %d: %s", info.ExitCode, strings.TrimSpace(out.String()))
		}
	}
	return out.String(), nil
}

func applyConfig() (string, error) {
	// ensure each subscription was pulled at least once so its
	// proxy-server-nameserver/rules are cached; fresh cache = no pull
	for _, s := range cfg.Subscriptions {
		_, _, _, _ = fetchProxies(s, false)
	}
	yamlText, err := generateYAML(false)
	if err != nil {
		return "", err
	}
	script := `set -e
cp /etc/openclash/config/substore.yaml /etc/openclash/config/substore.yaml.panel-bak 2>/dev/null || true
cat > /tmp/panel.yaml
/etc/openclash/clash -t -d /tmp -f /tmp/panel.yaml >/tmp/panel-test.log 2>&1 || { cat /tmp/panel-test.log; exit 1; }
cp /tmp/panel.yaml /etc/openclash/config/substore.yaml
/etc/init.d/openclash restart >/dev/null 2>&1 &
echo OK`
	out, err := dockerExec(openclashContainer(), []string{"sh", "-c", script}, []byte(yamlText))
	if err != nil {
		// rollback
		_, _ = dockerExec(openclashContainer(), []string{"sh", "-c", "cp /etc/openclash/config/substore.yaml.panel-bak /etc/openclash/config/substore.yaml 2>/dev/null; /etc/init.d/openclash restart >/dev/null 2>&1 & echo rolled-back"}, nil)
		return out, fmt.Errorf("应用失败已回滚: %w", err)
	}
	for _, c := range activeChains() {
		if c.Front.Type == "all" && !c.FrontInit {
			go initChainFront(c.ID)
		}
	}
	return out, nil
}

// first apply only: point a manual chain front group at the current HK node,
// so the chained hop starts from a known-good exit. Later user picks stick.
func initChainFront(id string) {
	cfgMu.Lock()
	var frontName string
	for _, c := range chains {
		if c.ID == id {
			frontName = c.frontGroupName()
		}
	}
	cfgMu.Unlock()
	if frontName == "" {
		return
	}
	for i := 0; i < 30; i++ {
		time.Sleep(2 * time.Second)
		code, data, err := mihomoDo("GET", "/proxies", nil)
		if err != nil || code != 200 {
			continue
		}
		var doc struct {
			Proxies map[string]struct {
				Now string `json:"now"`
			} `json:"proxies"`
		}
		if json.Unmarshal(data, &doc) != nil {
			continue
		}
		hkNow := doc.Proxies["🇭🇰 香港"].Now
		front, ok := doc.Proxies[frontName]
		if hkNow == "" || !ok {
			continue
		}
		if front.Now != hkNow {
			body, _ := json.Marshal(map[string]string{"name": hkNow})
			code, _, err = mihomoDo("PUT", "/proxies/"+url.PathEscape(frontName), bytes.NewReader(body))
			if err != nil || (code != 200 && code != 204) {
				continue
			}
		}
		cfgMu.Lock()
		for j := range chains {
			if chains[j].ID == id {
				chains[j].FrontInit = true
			}
		}
		_ = saveChains()
		cfgMu.Unlock()
		log.Printf("chain front group %s initialized to current HK node", frontName)
		return
	}
}

func main() {
	dataDir = os.Getenv("DATA_DIR")
	if dataDir == "" {
		dataDir = "./data"
	}
	_ = os.MkdirAll(dataDir, 0o755)
	selfBase = os.Getenv("SELF_BASE")
	if selfBase == "" {
		selfBase = "http://localhost:3002"
	}
	loadCfg()
	loadChains()
	loadSubInfos()
	loadSubDNS()
	loadSubRules()
	// seed from env on first run: SEED_SUBS=name|url|ua;name|url|ua  (internal migration)
	if len(cfg.Subscriptions) == 0 {
		if seed := os.Getenv("SEED_SUBS"); seed != "" {
			for _, part := range strings.Split(seed, ";") {
				f := strings.SplitN(part, "|", 3)
				if len(f) >= 2 {
					ua := "clash.meta"
					if len(f) == 3 && f[2] != "" {
						ua = f[2]
					}
					cfg.Subscriptions = append(cfg.Subscriptions, Subscription{ID: newID(), Name: f[0], URL: f[1], UA: ua})
				}
			}
			cfg.Template = TemplateOpts{AI: true, Media: true, CNDirect: true, Telegram: true, GitHub: true}
			_ = saveCfg()
			log.Printf("seeded %d subscriptions", len(cfg.Subscriptions))
		}
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/config", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		defer cfgMu.Unlock()
		writeJSON(w, 200, publicCfg())
	})
	mux.HandleFunc("GET /api/subscriptions/{id}", func(w http.ResponseWriter, r *http.Request) {
		// edit dialog only: return full URL (user's own LAN panel, explicit request); never log it
		cfgMu.Lock()
		defer cfgMu.Unlock()
		sub := subByID(r.PathValue("id"))
		if sub == nil {
			writeJSON(w, 404, map[string]string{"error": "订阅不存在"})
			return
		}
		out := *sub
		if out.Exclude == nil {
			d := defaultExclude
			out.Exclude = &d
		}
		writeJSON(w, 200, out)
	})
	mux.HandleFunc("PUT /api/config", func(w http.ResponseWriter, r *http.Request) {
		var in Config
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		cfgMu.Lock()
		defer cfgMu.Unlock()
		// restore masked URLs from existing
		for i, s := range in.Subscriptions {
			if strings.HasSuffix(s.URL, "/***") || s.URL == "***" {
				if old := subByID(s.ID); old != nil {
					in.Subscriptions[i].URL = old.URL
				}
			}
			if in.Subscriptions[i].ID == "" {
				in.Subscriptions[i].ID = newID()
			}
		}
		for i := range in.Rules {
			if in.Rules[i].ID == "" {
				in.Rules[i].ID = newID()
			}
			// normalize: domain / single IP / CIDR (canonical network form)
			d := strings.TrimSpace(strings.ToLower(in.Rules[i].Domain))
			d = strings.TrimPrefix(strings.TrimPrefix(d, "https://"), "http://")
			if _, ipnet, err := net.ParseCIDR(d); err == nil {
				d = ipnet.String()
			} else if net.ParseIP(d) == nil {
				d = strings.Split(d, "/")[0]
			}
			in.Rules[i].Domain = d
			seen := map[string]bool{d: true}
			domains := in.Rules[i].Domains[:0]
			for _, raw := range in.Rules[i].Domains {
				dd := strings.TrimSpace(strings.ToLower(raw))
				dd = strings.TrimPrefix(strings.TrimPrefix(dd, "https://"), "http://")
				dd = strings.Split(dd, "/")[0]
				if dd == "" || seen[dd] {
					continue
				}
				seen[dd] = true
				domains = append(domains, dd)
			}
			in.Rules[i].Domains = domains
			in.Rules[i].Name = strings.TrimSpace(in.Rules[i].Name)
			in.Rules[i].Icon = strings.TrimSpace(in.Rules[i].Icon)
		}
		cfg = in
		if err := saveCfg(); err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, publicCfg())
	})
	mux.HandleFunc("GET /api/nodes/{id}", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		sub := subByID(r.PathValue("id"))
		var s Subscription
		if sub != nil {
			s = *sub
		}
		cfgMu.Unlock()
		if sub == nil {
			writeJSON(w, 404, map[string]string{"error": "订阅不存在"})
			return
		}
		_, nodes, info, err := fetchProxies(s, false)
		if err != nil {
			writeJSON(w, 502, map[string]string{"error": err.Error()})
			return
		}
		if info == nil {
			subInfoMu.Lock()
			info = subInfos[s.ID]
			subInfoMu.Unlock()
		}
		writeJSON(w, 200, map[string]any{"nodes": nodes, "info": info, "ruleCount": cachedSubRuleCount(s.ID), "fetchedAt": subFetchedAt(s.ID).Unix()})
	})
	mux.HandleFunc("POST /api/subscriptions/{id}/refresh", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		sub := subByID(r.PathValue("id"))
		var s Subscription
		if sub != nil {
			s = *sub
		}
		cfgMu.Unlock()
		if sub == nil {
			writeJSON(w, 404, map[string]string{"error": "订阅不存在"})
			return
		}
		_, nodes, info, err := fetchProxies(s, true)
		if err != nil {
			writeJSON(w, 502, map[string]string{"error": err.Error()})
			return
		}
		// ask mihomo to re-pull this provider now (best effort; panel cache already fresh)
		_, _, _ = mihomoDo("PUT", "/providers/proxies/sub-"+s.ID, nil)
		writeJSON(w, 200, map[string]any{"nodes": nodes, "info": info, "ruleCount": cachedSubRuleCount(s.ID), "fetchedAt": subFetchedAt(s.ID).Unix()})
	})
	mux.HandleFunc("POST /api/test-sub", func(w http.ResponseWriter, r *http.Request) {
		var in Subscription
		_ = json.NewDecoder(r.Body).Decode(&in)
		if strings.HasSuffix(in.URL, "/***") {
			cfgMu.Lock()
			if old := subByID(in.ID); old != nil {
				in.URL = old.URL
			}
			cfgMu.Unlock()
		}
		_, nodes, info, err := fetchProxies(in, true)
		if err != nil {
			writeJSON(w, 502, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"count": len(nodes), "nodes": nodes, "info": info})
	})
	mux.HandleFunc("GET /provider/{file}", func(w http.ResponseWriter, r *http.Request) {
		id := strings.TrimSuffix(r.PathValue("file"), ".yaml")
		cfgMu.Lock()
		sub := subByID(id)
		var s Subscription
		if sub != nil {
			s = *sub
		}
		cfgMu.Unlock()
		if sub == nil {
			http.NotFound(w, r)
			return
		}
		proxies, _, _, err := fetchProxies(s, false)
		if err != nil {
			http.Error(w, err.Error(), 502)
			return
		}
		out, _ := yaml.Marshal(map[string]any{"proxies": proxies})
		w.Header().Set("Content-Type", "text/yaml")
		_, _ = w.Write(out)
	})
	mux.HandleFunc("POST /api/apply", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		defer cfgMu.Unlock()
		out, err := applyConfig()
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error(), "output": out})
			return
		}
		// every successful apply snapshots the applied state (keep newest 20)
		if _, err := snapshotLocked("应用成功"); err != nil {
			log.Printf("backup snapshot after apply failed: %v", err)
		}
		writeJSON(w, 200, map[string]string{"output": strings.TrimSpace(out)})
	})
	mux.HandleFunc("GET /api/preview", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		defer cfgMu.Unlock()
		y, err := generateYAML(true) // preview masks chain credentials
		if err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, y)
	})
	mux.HandleFunc("GET /api/chains", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		defer cfgMu.Unlock()
		writeJSON(w, 200, publicChains())
	})
	saveChainReq := func(w http.ResponseWriter, r *http.Request, id string) {
		var in ChainNode
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		cfgMu.Lock()
		defer cfgMu.Unlock()
		if in.Type == "" {
			in.Type = "socks5"
		}
		if id == "" {
			in.ID = newID()
			chains = append(chains, in)
		} else {
			found := false
			for i := range chains {
				if chains[i].ID == id {
					if in.Password == "" {
						in.Password = chains[i].Password // blank = keep existing
					}
					in.ID = id
					in.FrontInit = chains[i].FrontInit
					chains[i] = in
					found = true
				}
			}
			if !found {
				writeJSON(w, 404, map[string]string{"error": "链式节点不存在"})
				return
			}
		}
		if err := saveChains(); err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, publicChains())
	}
	mux.HandleFunc("POST /api/chains", func(w http.ResponseWriter, r *http.Request) { saveChainReq(w, r, "") })
	mux.HandleFunc("PUT /api/chains/{id}", func(w http.ResponseWriter, r *http.Request) {
		saveChainReq(w, r, r.PathValue("id"))
	})
	mux.HandleFunc("DELETE /api/chains/{id}", func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		defer cfgMu.Unlock()
		id := r.PathValue("id")
		out := chains[:0]
		for _, c := range chains {
			if c.ID != id {
				out = append(out, c)
			}
		}
		chains = out
		if err := saveChains(); err != nil {
			writeJSON(w, 500, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, 200, publicChains())
	})
	registerMihomo(mux)
	registerBackups(mux)
	registerAppExits(mux)
	sub, _ := fs.Sub(distFS, "dist")
	fileServer := http.FileServer(http.FS(sub))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if _, err := fs.Stat(sub, strings.TrimPrefix(r.URL.Path, "/")); err != nil {
			r.URL.Path = "/"
		}
		fileServer.ServeHTTP(w, r)
	})
	port := os.Getenv("PORT")
	if port == "" {
		port = "3002"
	}
	log.Printf("clash-panel listening on :%s", port)
	log.Fatal(http.ListenAndServe(":"+port, mux))
}
