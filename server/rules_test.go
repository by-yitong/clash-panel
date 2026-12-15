package main

import "testing"

func TestParseSubRule(t *testing.T) {
	key, target, rebuild, ok := parseSubRule("DOMAIN-SUFFIX,dl.google.com,🚀 节点选择")
	if !ok || key != "domain-suffix,dl.google.com" || target != "🚀 节点选择" {
		t.Fatalf("basic: %q %q %v", key, target, ok)
	}
	if got := rebuild("🚀 默认代理"); got != "DOMAIN-SUFFIX,dl.google.com,🚀 默认代理" {
		t.Fatalf("rebuild: %s", got)
	}
	// logical rule with commas inside parens
	_, target, rebuild, ok = parseSubRule("AND,((DST-PORT,443),(NETWORK,UDP)),REJECT")
	if !ok || target != "REJECT" || rebuild("REJECT") != "AND,((DST-PORT,443),(NETWORK,UDP)),REJECT" {
		t.Fatalf("logical: %q %v", target, ok)
	}
	// opts preserved
	_, _, rebuild, ok = parseSubRule("IP-CIDR,10.0.0.0/8,🎯 国内直连,no-resolve")
	if !ok || rebuild("🎯 国内直连") != "IP-CIDR,10.0.0.0/8,🎯 国内直连,no-resolve" {
		t.Fatal("opts")
	}
	for _, bad := range []string{"MATCH,🐟 漏网之鱼", "RULE-SET,ads,REJECT", "DOMAIN-SUFFIX,only-two", ""} {
		if _, _, _, ok := parseSubRule(bad); ok {
			t.Fatalf("should skip %q", bad)
		}
	}
}

func TestMapSubTarget(t *testing.T) {
	sub := Subscription{Name: "机场A"}
	un := map[string]int{}
	cases := map[string]string{
		"🚀 节点选择":    "🚀 默认代理",
		"🚀节点选择":     "🚀 默认代理",
		"🎯 国内直连":    "🎯 国内直连",
		"DIRECT":    "DIRECT",
		"🛑广告拦截":     "REJECT",
		"🌍 国外媒体":    "🎬 流媒体",
		"🎬媒体解锁":     "🎬 流媒体",
		"🎶 AI平台":    "🤖 AI",
		"🤖AI网站":     "🤖 AI",
		"🌏 国内媒体":    "🎯 国内直连",
		"📺 哔哩哔哩":    "🎯 国内直连",
		"🐟 漏网之鱼":    "🐟 漏网之鱼",
		"自动选择":      "📦 机场A",
		"Ⓜ️ 微软服务":   "🚀 默认代理",
		"🎥 Netflix": "🎬 流媒体",
	}
	for in, want := range cases {
		if got := mapSubTarget(in, sub, un); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
}

// configured common app (multi-domain) wins over merged subscription
// rules; unconfigured apps emit nothing and fall through to them
func TestAppRulePriority(t *testing.T) {
	oldCfg, oldChains := cfg, chains
	defer func() { cfg, chains = oldCfg, oldChains }()
	cfg = Config{
		Subscriptions: []Subscription{{ID: "s1", Name: "机场A"}},
		Rules: []SiteRule{{
			ID: "r1", AppID: "github", Name: "GitHub", Icon: "🐙",
			Domain: "github.com", Domains: []string{"githubusercontent.com"},
			Target: Target{Type: "direct"},
		}},
	}
	chains = nil
	subRulesMu.Lock()
	oldSub := subRules
	subRules = map[string][]string{"s1": {
		"DOMAIN-SUFFIX,github.com,🚀 节点选择",
		"DOMAIN-SUFFIX,google.com,🚀 节点选择",
	}}
	subRulesMu.Unlock()
	defer func() { subRulesMu.Lock(); subRules = oldSub; subRulesMu.Unlock() }()

	y, err := generateYAML(true)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"DOMAIN-SUFFIX,github.com,DIRECT",
		"DOMAIN-SUFFIX,githubusercontent.com,DIRECT",
		"DOMAIN-SUFFIX,google.com,", // unconfigured: subscription rule (yaml-escaped emoji)
	} {
		if !contains(y, want) {
			t.Errorf("missing %q", want)
		}
	}
	if contains(y, "DOMAIN-SUFFIX,github.com,🚀 默认代理") {
		t.Error("subscription rule should not override configured app")
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
