package main

import (
	"encoding/json"
	"net"
	"net/http"
	"regexp"
	"strings"
)

// Effective exit per preset common app: which rule in the generated
// config a domain hits first, and what target that rule points at.
// The frontend resolves the target group to its current node via the
// mihomo proxies data it already loads.
//
// Rule order mirrors generateYAML: manual site rules > X chain >
// tailscale direct > merged subscription rules > template GEOSITE >
// MATCH. Keep the two in sync.

type appExit struct {
	Target    string            `json:"target"`              // group name / DIRECT / REJECT
	Source    string            `json:"source"`              // manual | chain | subscription | template | fallback
	Rule      string            `json:"rule"`                // matched rule, e.g. DOMAIN-SUFFIX,github.com
	Domain    string            `json:"domain"`              // domain the match was computed for (first)
	Mixed     bool              `json:"mixed,omitempty"`     // app domains don't all share one target
	PerDomain map[string]string `json:"perDomain,omitempty"` // domain -> target, only when Mixed
}

type sourcedRule struct {
	raw    string
	source string
}

// effectiveRules rebuilds the generated rule list with provenance.
// c may be an unsaved config from the frontend (subscription URLs are
// masked there; only id/name/mergeRules matter here). Chains always
// come from the saved state: they are persisted via their own API.
func effectiveRules(c Config) []sourcedRule {
	var out []sourcedRule
	extra := map[string]map[string]any{}
	for _, r := range c.Rules {
		for _, raw := range append([]string{r.Domain}, r.Domains...) {
			d := strings.TrimSpace(strings.ToLower(raw))
			d = strings.TrimPrefix(strings.TrimPrefix(d, "https://"), "http://")
			d = strings.Split(d, "/")[0]
			if d == "" || net.ParseIP(d) != nil {
				continue // IP rules never match an app domain
			}
			out = append(out, sourcedRule{
				"DOMAIN-SUFFIX," + d + "," + targetGroupFor(r.Target, extra, c.Subscriptions),
				"manual",
			})
		}
	}
	if c.Template.X == nil || *c.Template.X {
		if chains := activeChains(); len(chains) > 0 {
			g := chains[0].groupName()
			for _, d := range []string{"x.com", "twitter.com", "twimg.com", "t.co"} {
				out = append(out, sourcedRule{"DOMAIN-SUFFIX," + d + "," + g, "chain"})
			}
		}
	}
	out = append(out,
		sourcedRule{"DOMAIN-SUFFIX,tailscale.com,DIRECT", "template"},
		sourcedRule{"DOMAIN-SUFFIX,tailscale.io,DIRECT", "template"},
	)
	// dedupe like generateYAML: first occurrence of type+payload wins,
	// and the seen set seeds the subscription-rule merge
	seen := map[string]bool{}
	deduped := out[:0]
	for _, r := range out {
		if key, _, _, ok := parseSubRule(r.raw); ok {
			if seen[key] {
				continue
			}
			seen[key] = true
		}
		deduped = append(deduped, r)
	}
	out = deduped
	subMerged, _, _ := mergedSubRulesFor(c.Subscriptions, seen)
	for _, raw := range subMerged {
		out = append(out, sourcedRule{raw, "subscription"})
	}
	if c.Template.AI {
		out = append(out,
			sourcedRule{"GEOSITE,openai,🤖 AI", "template"},
			sourcedRule{"GEOSITE,anthropic,🤖 AI", "template"},
			sourcedRule{"GEOSITE,google-gemini,🤖 AI", "template"},
		)
	}
	if c.Template.Media {
		out = append(out,
			sourcedRule{"GEOSITE,youtube,🎬 流媒体", "template"},
			sourcedRule{"GEOSITE,netflix,🎬 流媒体", "template"},
			sourcedRule{"GEOSITE,disney,🎬 流媒体", "template"},
		)
	}
	if c.Template.Telegram {
		out = append(out, sourcedRule{"GEOSITE,telegram,🚀 默认代理", "template"})
	}
	if c.Template.GitHub {
		out = append(out, sourcedRule{"GEOSITE,github,🚀 默认代理", "template"})
	}
	// GEOSITE,cn / GEOIP,cn can't be decided from a bare domain here;
	// preset app domains are not CN-geosite members, so skip to MATCH.
	out = append(out, sourcedRule{"MATCH,🐟 漏网之鱼", "fallback"})
	return out
}

// geosite payload -> domain suffixes, for the categories preset apps
// can plausibly hit. Unknown categories (cn, category-*) don't match.
var geositeDomains = map[string][]string{
	"github":        {"github.com", "githubusercontent.com", "githubassets.com", "github.io"},
	"openai":        {"openai.com", "chatgpt.com", "oaistatic.com", "oaiusercontent.com"},
	"anthropic":     {"anthropic.com", "claude.ai", "claude.com"},
	"google":        {"google.com", "googleapis.com", "gstatic.com", "googleusercontent.com", "youtube.com", "youtu.be", "googlevideo.com", "ytimg.com"},
	"google-gemini": {"gemini.google.com", "aistudio.google.com"},
	"youtube":       {"youtube.com", "youtu.be", "googlevideo.com", "ytimg.com", "youtube-nocookie.com"},
	"netflix":       {"netflix.com", "nflxvideo.net", "nflximg.net", "nflxso.net"},
	"disney":        {"disneyplus.com", "disney.com"},
	"telegram":      {"telegram.org", "t.me", "telegram.me"},
	"microsoft":     {"microsoft.com", "live.com", "office.com", "windows.net", "azure.com", "outlook.com", "bing.com"},
	"apple":         {"apple.com", "icloud.com", "mzstatic.com"},
	"amazon":        {"amazon.com", "amazonaws.com", "media-amazon.com"},
	"spotify":       {"spotify.com", "scdn.co", "spotifycdn.com"},
	"discord":       {"discord.com", "discord.gg", "discordapp.com", "discord.media"},
	"reddit":        {"reddit.com", "redd.it", "redditstatic.com"},
	"twitch":        {"twitch.tv", "ttvnw.net", "twitchcdn.net"},
	"wikipedia":     {"wikipedia.org", "wikimedia.org"},
	"wikimedia":     {"wikipedia.org", "wikimedia.org"},
	"twitter":       {"x.com", "twitter.com", "twimg.com", "t.co"},
	"x":             {"x.com", "twitter.com", "twimg.com", "t.co"},
}

func suffixMatch(domain, suffix string) bool {
	suffix = strings.TrimPrefix(strings.TrimPrefix(suffix, "+."), ".")
	return domain == suffix || strings.HasSuffix(domain, "."+suffix)
}

// matchDomainRule reports whether one generated rule matches a domain,
// and its target. Only domain-ish rule types can match.
func matchDomainRule(raw, domain string) (target string, ok bool) {
	if strings.HasPrefix(raw, "MATCH,") {
		return strings.TrimPrefix(raw, "MATCH,"), true
	}
	key, tgt, _, parsed := parseSubRule(raw)
	if !parsed {
		return "", false
	}
	typ, payload, _ := strings.Cut(key, ",")
	switch typ {
	case "domain":
		return tgt, domain == payload
	case "domain-suffix":
		return tgt, suffixMatch(domain, payload)
	case "domain-keyword":
		return tgt, strings.Contains(domain, payload)
	case "domain-regex":
		re, err := regexp.Compile(payload)
		return tgt, err == nil && re.MatchString(domain)
	case "geosite":
		name, _, _ := strings.Cut(payload, "@") // strip @cn-style attributes
		for _, suffix := range geositeDomains[name] {
			if suffixMatch(domain, suffix) {
				return tgt, true
			}
		}
	}
	return "", false
}

func exitForDomain(rules []sourcedRule, domain string) appExit {
	domain = strings.ToLower(strings.TrimSpace(domain))
	for _, r := range rules {
		if target, ok := matchDomainRule(r.raw, domain); ok {
			rule := r.raw
			if _, _, _, parsed := parseSubRule(r.raw); parsed {
				// type+payload only, original case, no target/opts
				if j := strings.Index(r.raw, ")),"); j >= 0 {
					rule = r.raw[:j+2]
				} else if parts := strings.Split(r.raw, ","); len(parts) >= 2 {
					rule = parts[0] + "," + parts[1]
				}
			}
			return appExit{Target: target, Source: r.source, Rule: rule, Domain: domain}
		}
	}
	return appExit{Target: "🐟 漏网之鱼", Source: "fallback", Rule: "MATCH", Domain: domain}
}

func registerAppExits(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/app-exits", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Apps []struct {
				AppID   string   `json:"appId"`
				Domains []string `json:"domains"`
			} `json:"apps"`
			Config *Config `json:"config,omitempty"` // unsaved edits preview; never persisted
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
			writeJSON(w, 400, map[string]string{"error": err.Error()})
			return
		}
		if len(in.Apps) > 64 {
			writeJSON(w, 400, map[string]string{"error": "apps 太多"})
			return
		}
		cfgMu.Lock()
		c := cfg
		if in.Config != nil {
			c = *in.Config
		}
		rules := effectiveRules(c)
		cfgMu.Unlock()

		exits := map[string]appExit{}
		for _, app := range in.Apps {
			if app.AppID == "" || len(app.Domains) == 0 || len(app.Domains) > 16 {
				continue
			}
			first := exitForDomain(rules, app.Domains[0])
			per := map[string]string{first.Domain: first.Target}
			for _, d := range app.Domains[1:] {
				e := exitForDomain(rules, d)
				per[e.Domain] = e.Target
				if e.Target != first.Target {
					first.Mixed = true
				}
			}
			if first.Mixed {
				first.PerDomain = per
			}
			exits[app.AppID] = first
		}
		writeJSON(w, 200, map[string]any{"exits": exits})
	})
}
