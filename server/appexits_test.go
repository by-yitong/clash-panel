package main

import "testing"

func TestExitForDomain(t *testing.T) {
	oldChains := chains
	chains = nil
	defer func() { chains = oldChains }()
	subRulesMu.Lock()
	oldSub := subRules
	subRules = map[string][]string{"s1": {
		"DOMAIN-SUFFIX,github.com,🚀 节点选择",
		"DOMAIN-SUFFIX,google.com,🎬 国外媒体",
		"DOMAIN-KEYWORD,netflix,🎬 国外媒体",
		"GEOSITE,telegram,🚀 节点选择",
		"DOMAIN-SUFFIX,ads.example.com,🛑广告拦截",
	}}
	subRulesMu.Unlock()
	defer func() { subRulesMu.Lock(); subRules = oldSub; subRulesMu.Unlock() }()

	c := Config{
		Subscriptions: []Subscription{{ID: "s1", Name: "机场A"}},
		Rules: []SiteRule{{
			ID: "r1", AppID: "claude", Domain: "claude.ai", Domains: []string{"anthropic.com"},
			Target: Target{Type: "group", Group: "🇭🇰 香港"},
		}},
		Template: TemplateOpts{AI: true, Media: true, Telegram: true, GitHub: true},
	}
	rules := effectiveRules(c)
	cases := []struct{ domain, target, source string }{
		{"claude.ai", "🇭🇰 香港", "manual"},          // manual app rule wins
		{"api.anthropic.com", "🇭🇰 香港", "manual"},  // suffix match
		{"github.com", "🚀 默认代理", "subscription"}, // sub rule before template GEOSITE,github
		{"www.google.com", "🎬 流媒体", "subscription"},
		{"netflix.com", "🎬 流媒体", "subscription"}, // DOMAIN-KEYWORD
		{"telegram.org", "🚀 默认代理", "subscription"}, // GEOSITE in sub rules
		{"chatgpt.com", "🤖 AI", "template"},          // no sub rule -> template
		{"youtube.com", "🎬 流媒体", "template"},
		{"ads.example.com", "REJECT", "subscription"},
		{"wikipedia.org", "🐟 漏网之鱼", "fallback"},
	}
	for _, tc := range cases {
		e := exitForDomain(rules, tc.domain)
		if e.Target != tc.target || e.Source != tc.source {
			t.Errorf("%s -> %q/%s (rule %s), want %q/%s", tc.domain, e.Target, e.Source, e.Rule, tc.target, tc.source)
		}
	}

	// mergeRules off: subscription rules drop out, template takes over
	off := false
	c.Subscriptions[0].MergeRules = &off
	rules = effectiveRules(c)
	if e := exitForDomain(rules, "google.com"); e.Source != "fallback" {
		t.Errorf("merge off google.com -> %q/%s, want fallback", e.Target, e.Source)
	}
	if e := exitForDomain(rules, "github.com"); e.Source != "template" || e.Target != "🚀 默认代理" {
		t.Errorf("merge off github.com -> %q/%s, want template default", e.Target, e.Source)
	}
}
