/*
SubStore 订阅转换脚本（基于你提供的版本改造）
新增：
- UserRules：从 GitHub txt 读取自定义 Clash 规则（方案B：每行包含策略）
- Google：谷歌全家桶策略组 + GEOSITE,GOOGLE,Google 分流
- 链式代理（Clash Meta relay）：前置代理 -> Socks5 落地（保留兼容）
- dialer-proxy（mihomo 新版）：在落地节点上设置 dialer-proxy: 前置代理（新增兼容）
  - dialer 模式直接提供「落地节点」与按地区生成的「落地到X」策略组，AI/Google 等分组可直接选择
  - relay 兼容模式仍保留「链式代理」relay 组
  - AI 仍默认美国节点
  - 通过 arguments 注入 socks5 节点：socks_host / socks_port / socks_user / socks_pass / socks_name
  - 新增开关：dialer / relay（默认 dialer=true、relay=false）

移除：
- TikTok / EHentai / PikPak / Crypto / Bahamut / Spotify 的分组与规则
*/

const inArg = typeof $arguments !== "undefined" ? $arguments : {};

// Sub-Store does not provide a reliable client identifier. Keep Mihomo as
// the default output, but allow a caller to request the Stash/iOS dialect
// explicitly with `#stash=true` (or `#target=stash`).
const stashTarget = parseBool(inArg.stash) || String(inArg.target || inArg.client || "").toLowerCase() === "stash";

const loadBalance = parseBool(inArg.loadbalance) || false,
  landing = parseBool(inArg.landing) || false,
  // IPv6 is required for IPv6-only endpoints. Keep an explicit ipv6=false
  // opt-out for clients that cannot route IPv6.
  ipv6Enabled = inArg.ipv6 === undefined ? true : parseBool(inArg.ipv6),
  fullConfig = parseBool(inArg.full) || false,
  keepAliveEnabled = parseBool(inArg.keepalive) || false,
  fakeIPEnabled = parseBool(inArg.fakeip) || false;

// 链式实现方式开关：默认使用 Mihomo/Stash 推荐的 dialer-proxy，关闭已弃用的 relay。
// 如需兼容旧版 Clash Meta，可显式传入 relay=true。
const relayEnabledArg = inArg.relay === undefined ? false : parseBool(inArg.relay);
// Relay and dialer-proxy are alternative chain implementations. When relay is
// explicitly enabled, disable the default dialer unless the caller explicitly
// opts into both (which is unsupported by Mihomo and can double-chain).
const dialerEnabled = relayEnabledArg ? false : (inArg.dialer === undefined ? true : parseBool(inArg.dialer));

// ---- Socks5 落地参数（Sub-Store arguments 传入）----
// 兼容旧的单节点参数，同时支持 socks_nodes JSON 配置多个落地节点。
const socksHost = (inArg.socks_host || "").trim();
const socksPort = Number(inArg.socks_port || 1080);
const socksUser = (inArg.socks_user || "").trim();
const socksPass = (inArg.socks_pass || "").trim();
const socksName = (inArg.socks_name || "Socks5-落地").trim();

function parseSocksNodes() {
  const raw = String(inArg.socks_nodes || "").trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const nodes = parsed
          .map((item, index) => ({
            name: String(item.name || `Socks5-落地-${index + 1}`).trim(),
            host: String(item.host || item.server || "").trim(),
            port: Number(item.port || 1080),
            user: String(item.user || item.username || "").trim(),
            pass: String(item.pass || item.password || "").trim(),
          }))
          .filter((item) => item.host);
        if (nodes.length) return nodes;
      }
    } catch {
      // JSON 无效时回退到兼容的单节点参数。
    }
  }
  return socksHost
    ? [{ name: socksName, host: socksHost, port: socksPort, user: socksUser, pass: socksPass }]
    : [];
}

const socksNodes = parseSocksNodes();
const socksNames = socksNodes.map((node) => node.name);

// ---- 自定义落地节点（landing_nodes JSON）----
// 与 socks_nodes 不同，landing_nodes 接受任意 Clash/Mihomo 代理节点定义：
// 除 name/type/server/port 外，其余字段（cipher、uuid、tls、ws-opts 等）原样透传。
// 可传 JSON 数组、单个对象，或它们的 JSON 字符串。
function parseLandingNodes() {
  const raw = inArg.landing_nodes;
  let parsed;
  if (Array.isArray(raw)) {
    parsed = raw;
  } else if (raw && typeof raw === "object") {
    parsed = [raw];
  } else {
    const text = String(raw || "").trim();
    if (!text) return [];
    try {
      parsed = JSON.parse(text);
    } catch {
      return [];
    }
  }

  const list = Array.isArray(parsed) ? parsed : [parsed];
  const seen = new Set();
  return list
    .map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const node = { ...item };
      node.name = String(item.name || `自定义落地-${index + 1}`).trim();
      node.type = String(item.type || "").trim();
      node.server = String(item.server || "").trim();
      node.port = Number(item.port);
      if (!node.name || !node.type || !node.server) return null;
      if (!Number.isInteger(node.port) || node.port < 1 || node.port > 65535) return null;
      if (seen.has(node.name)) return null;
      seen.add(node.name);
      return node;
    })
    .filter(Boolean);
}

const landingNodes = parseLandingNodes();
const landingNodeNames = landingNodes.map((node) => node.name);

// 落地节点识别正则：默认沿用原先的“家宽/家庭/商宽/星链/落地”规则，
// 也可以通过 landing_regex（别名 landing_filter）自定义。
const DEFAULT_LANDING_PATTERN = "家宽|家庭|家庭宽带|商宽|商业宽带|星链|Starlink|落地";
function resolveLandingPattern() {
  const candidate = String(inArg.landing_regex || inArg.landing_filter || "")
    .trim()
    .replace(/^\(\?i\)/, "");
  if (!candidate) return DEFAULT_LANDING_PATTERN;
  try {
    new RegExp(candidate, "i");
    return candidate;
  } catch {
    return DEFAULT_LANDING_PATTERN;
  }
}
const landingPattern = resolveLandingPattern();
const landingFilter = `(?i)${landingPattern}`;
const landingRegex = new RegExp(landingPattern, "i");

// socks_nodes 与 landing_nodes 都是显式配置的链式落地节点，保持 socks 在前，
// 这样未手动切换「落地节点」组时默认出口仍是 Socks5（与旧行为一致）。
const chainNodeNames = [...new Set([...socksNames, ...landingNodeNames])];
const chainNodeNameSet = new Set(chainNodeNames);

// relay 组名（单落地时保持旧名称，多落地时每个落地一个 relay 组）
const relayGroupName = "链式-落地";

function isDialerEnabled() {
  // 只要有 landing 且未切换到 relay，就按 dialer 模式处理。
  // 不再要求必须显式配置 socks_nodes/landing_nodes：订阅中匹配落地正则的
  // 节点同样需要 dialer-proxy，才能直接选「落地节点」/地区组走前置 -> 落地。
  return dialerEnabled && landing;
}

function isRelayEnabled() {
  return relayEnabledArg && landing;
}

function buildBaseLists({
  landing,
  chainGroup,
  landingDirect,
  regionGroupNames = [],
  lowCost,
  countryInfo,
  countryNames,
  hasCF,
}) {
  const countryGroupNames = countryNames || countryInfo
    .filter((item) => item.count > 2)
    .map((item) => item.country + "节点");

  const nodeGroups = hasCF ? [...countryGroupNames, "CF节点"] : countryGroupNames;
  const selector = ["故障转移"];
  if (chainGroup) selector.push("链式代理");
  if (landing) selector.push("落地节点");
  selector.push(...regionGroupNames);
  selector.push(...nodeGroups);
  if (lowCost) selector.push("低倍率节点");
  selector.push("手动选择", "DIRECT");

  const defaultProxies = ["选择节点"];
  if (chainGroup) defaultProxies.push("链式代理");
  if (landingDirect) defaultProxies.push("落地节点");
  defaultProxies.push(...regionGroupNames);
  defaultProxies.push(...nodeGroups);
  if (lowCost) defaultProxies.push("低倍率节点");
  defaultProxies.push("手动选择", "直连");

  const defaultProxiesDirect = ["直连", ...nodeGroups, "选择节点", "手动选择"];
  if (lowCost) {
    defaultProxiesDirect.splice(1 + nodeGroups.length, 0, "低倍率节点");
  }

  const defaultFallback = [];
  if (landing) defaultFallback.push("落地节点");
  defaultFallback.push(...countryGroupNames);
  if (lowCost) defaultFallback.push("低倍率节点");
  defaultFallback.push("手动选择", "DIRECT");

  return {
    defaultProxies,
    defaultProxiesDirect,
    defaultSelector: selector,
    defaultFallback,
    countryGroupNames,
  };
}

// 规则集每小时刷新。仍使用 jsDelivr 或规则站点的资源沿用按小时变化的查询参数。
const RULE_UPDATE_INTERVAL = 3600;
const RULE_CACHE_VERSION = Math.floor(Date.now() / (RULE_UPDATE_INTERVAL * 1000));

function shortCacheUrl(url) {
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}v=${RULE_CACHE_VERSION}`;
}

function jsDelivrUrl(path) {
  const match = String(path).match(/^([^/]+\/[^@]+)@([^/]+)\/(.+)$/);
  if (!match) return shortCacheUrl(`https://gh.mondays.kdns.fr/raw.githubusercontent.com/${path}`);
  return shortCacheUrl(`https://gh.mondays.kdns.fr/raw.githubusercontent.com/${match[1]}/${match[2]}/${match[3]}`);
}

function githubRuleMirrorUrl(path) {
  return `https://gh.mondays.kdns.fr/raw.githubusercontent.com/${path}`;
}

const ruleProviders = {
  UserRules: {
    type: "http",
    behavior: "classical",
    format: "text",
    interval: RULE_UPDATE_INTERVAL,
    url: githubRuleMirrorUrl("xiaochou164/clash_rule/main/add_rule.txt"),
    path: "./ruleset/UserRules.txt",
  },
  ADBlock: {
    type: "http",
    behavior: "domain",
    format: "text",
    interval: RULE_UPDATE_INTERVAL,
    url: githubRuleMirrorUrl("Cats-Team/AdRules/main/adrules_domainset.txt"),
    path: "./ruleset/ADBlock.txt",
  },
  AutoDirect: {
    type: "http",
    behavior: "classical",
    format: "text",
    interval: RULE_UPDATE_INTERVAL,
    url: githubRuleMirrorUrl("xiaochou164/override-rules/main/direct.txt"),
    path: "./ruleset/AutoDirect.txt",
  },
  WalletBank: {
    type: "http",
    behavior: "classical",
    format: "text",
    interval: RULE_UPDATE_INTERVAL,
    url: githubRuleMirrorUrl("xiaochou164/override-rules/main/ruleset/WalletBank.list"),
    path: "./ruleset/WalletBank.list",
  },
  StaticResources: {
    type: "http",
    behavior: "domain",
    format: "text",
    interval: RULE_UPDATE_INTERVAL,
    url: shortCacheUrl("https://ruleset.skk.moe/Clash/domainset/cdn.txt"),
    path: "./ruleset/StaticResources.txt",
  },
  CDNResources: {
    type: "http",
    behavior: "classical",
    format: "text",
    interval: RULE_UPDATE_INTERVAL,
    url: shortCacheUrl("https://ruleset.skk.moe/Clash/non_ip/cdn.txt"),
    path: "./ruleset/CDNResources.txt",
  },
  AI: {
    type: "http",
    behavior: "classical",
    format: "text",
    interval: RULE_UPDATE_INTERVAL,
    url: shortCacheUrl("https://ruleset.skk.moe/Clash/non_ip/ai.txt"),
    path: "./ruleset/AI.txt",
  },
  SteamFix: {
    type: "http",
    behavior: "classical",
    format: "text",
    interval: RULE_UPDATE_INTERVAL,
    url: githubRuleMirrorUrl("powerfullz/override-rules/master/ruleset/SteamFix.list"),
    path: "./ruleset/SteamFix.list",
  },
  GoogleFCM: {
    type: "http",
    behavior: "classical",
    interval: RULE_UPDATE_INTERVAL,
    format: "text",
    path: "./ruleset/FirebaseCloudMessaging.list",
    url: githubRuleMirrorUrl("powerfullz/override-rules/master/ruleset/FirebaseCloudMessaging.list"),
  },
  AdditionalFilter: {
    type: "http",
    behavior: "classical",
    format: "text",
    interval: RULE_UPDATE_INTERVAL,
    url: githubRuleMirrorUrl("powerfullz/override-rules/master/ruleset/AdditionalFilter.list"),
    path: "./ruleset/AdditionalFilter.list",
  },
  AdditionalCDNResources: {
    type: "http",
    behavior: "classical",
    format: "text",
    interval: RULE_UPDATE_INTERVAL,
    url: githubRuleMirrorUrl("powerfullz/override-rules/master/ruleset/AdditionalCDNResources.list"),
    path: "./ruleset/AdditionalCDNResources.list",
  },
};

const rules = [
  // Tailscale traffic must never enter a proxy group. Keep these explicit in
  // addition to AutoDirect so the rule remains safe if the provider is stale.
  "DOMAIN-SUFFIX,ts.net,DIRECT",
  "DOMAIN-SUFFIX,tailscale.com,DIRECT",
  "IP-CIDR,100.100.100.100/32,DIRECT,no-resolve",
  "IP-CIDR,100.64.0.0/10,DIRECT,no-resolve",
  "IP-CIDR6,fd7a:115c:a1e0::/48,DIRECT,no-resolve",

  "RULE-SET,AutoDirect,DIRECT",

  // 自定义分流规则
  "RULE-SET,UserRules,选择节点",
  "IP-CIDR,172.245.228.215/32,DIRECT,no-resolve",
  "DOMAIN-SUFFIX,anyrouter.top,选择节点",
  "DOMAIN-SUFFIX,gds.google.com,Google",
  "RULE-SET,WalletBank,钱包/银行",

  "RULE-SET,ADBlock,广告拦截",
  "RULE-SET,AdditionalFilter,广告拦截",
  "RULE-SET,StaticResources,静态资源",
  "RULE-SET,CDNResources,静态资源",
  "RULE-SET,AdditionalCDNResources,静态资源",

  "RULE-SET,AI,AI",

  "RULE-SET,SteamFix,直连",
  "RULE-SET,GoogleFCM,直连",

  "GEOSITE,GOOGLE-PLAY@CN,直连",

  // 谷歌全家桶（如果你希望 YouTube 也算 Google，就放在 YouTube 之前）
  "GEOSITE,GOOGLE,Google",

  "GEOSITE,TELEGRAM,Telegram",
  "GEOSITE,YOUTUBE,YouTube",
  "GEOSITE,TWITTER,X",
  "GEOSITE,NETFLIX,Netflix",

  "GEOSITE,BILIBILI,Bilibili",
  "GEOSITE,MICROSOFT@CN,直连",
  "GEOSITE,GFW,选择节点",
  "GEOSITE,CN,直连",
  "GEOSITE,PRIVATE,直连",
  "GEOIP,NETFLIX,Netflix,no-resolve",
  "GEOIP,TELEGRAM,Telegram,no-resolve",
  "GEOIP,CN,直连",
  "GEOIP,PRIVATE,直连",
  "DST-PORT,22,SSH(22端口)",
  "MATCH,选择节点",
].map((rule) => {
  const [type, value, ...target] = rule.split(",");
  if (type !== "GEOSITE" && type !== "GEOIP") return rule;

  // 显式声明 MRS，避免 Clash Mi 自行生成指向 GitHub Raw 的下载地址。
  const category = type.toLowerCase();
  const tag = value.toLowerCase();
  const provider = `${category}-ruleset-${tag}`;
  ruleProviders[provider] = {
    type: "http",
    behavior: type === "GEOSITE" ? "domain" : "ipcidr",
    format: "mrs",
    interval: RULE_UPDATE_INTERVAL,
    url: githubRuleMirrorUrl(`MetaCubeX/meta-rules-dat/refs/heads/meta/geo/${category}/${tag}.mrs`),
    path: `./ruleset/${category}/${tag}.mrs`,
  };
  return ["RULE-SET", provider, ...target].join(",");
});

const snifferConfig = {
  sniff: {
    TLS: { ports: [443, 8443] },
    HTTP: { ports: [80, 8080, 8880] },
    QUIC: { ports: [443, 8443] },
  },
  "override-destination": false,
  enable: true,
  "force-dns-mapping": true,
  "skip-domain": ["Mijia Cloud", "dlg.io.mi.com", "+.push.apple.com"],
};

const domesticDns = ["https://doh.sundays.ink/dns-query"];
const foreignDns = [
  "https://dns.google/dns-query",
  "https://cloudflare-dns.com/dns-query",
];
const fallbackDns = ["https://dns.alidns.com/dns-query"];
const publicDns = ["223.5.5.5", "223.6.6.6", "1.1.1.1", "8.8.8.8"];
const directDns = [
  "https://dns.alidns.com/dns-query",
  "https://doh.pub/dns-query",
  "https://cloudflare-dns.com/dns-query",
  "https://dns.google/dns-query",
];
const tailscaleDns = ["100.100.100.100", "fd7a:115c:a1e0::53"];
const nameserverPolicy = {
  "+.230101.xyz": directDns,
  "+.kdns.fr": directDns,
  "+.ts.net": tailscaleDns,
  "geosite:cn,private": domesticDns,
  "geosite:geolocation-!cn": foreignDns,
};
const proxyServerNameserverPolicy = {
  "geosite:cn,private": domesticDns,
  "geosite:geolocation-!cn": fallbackDns,
};

const secureDnsCommon = {
  enable: true,
  ipv6: ipv6Enabled,
  // Keep proxy-server DNS independent from proxy rules to avoid a bootstrap
  // loop: proxy endpoints must resolve before any proxy can be selected.
  "prefer-h3": false,
  // Use public resolvers for bootstrap; do not inherit the ISP/router DNS.
  "default-nameserver": publicDns,
  nameserver: foreignDns,
  "nameserver-policy": nameserverPolicy,
  fallback: fallbackDns,
  "fallback-lazy-query": true,
  "fallback-filter": {
    geoip: false,
  },
  "proxy-server-nameserver": publicDns,
  "proxy-server-nameserver-policy": proxyServerNameserverPolicy,
  "direct-nameserver": directDns,
  "direct-nameserver-follow-policy": true,
  "respect-rules": false,
};

// Keep Tailscale's kernel tunnel ahead of the Clash TUN catch-all routes.
// Without these exclusions, DIRECT rules can still be captured by utun1024
// instead of reaching Tailscale's utun interface.
const tailscaleTun = {
  enable: true,
  stack: "mixed",
  "auto-route": true,
  "auto-detect-interface": true,
  "exclude-interface": ["Tailscale", "Tailscale Tunnel"],
  "route-exclude-address": [
    "100.64.0.0/10",
    "100.100.100.100/32",
    "fd7a:115c:a1e0::/48",
    "fd7a:115c:a1e0::53/128",
  ],
};

const dnsConfig = {
  ...secureDnsCommon,
  "enhanced-mode": "redir-host",
};

const dnsConfig2 = {
  ...secureDnsCommon,
  "enhanced-mode": "fake-ip",
  "fake-ip-range": "198.18.0.1/16",
  "fake-ip-filter": [
    "geosite:private",
    "geosite:connectivity-check",
    "geosite:cn",
    "Mijia Cloud",
    "dig.io.mi.com",
    "localhost.ptlogin2.qq.com",
    "*.icloud.com",
    "*.stun.*.*",
    "*.stun.*.*.*",
  ],
};

const geoxURL = {
  geoip: jsDelivrUrl("Loyalsoldier/v2ray-rules-dat@release/geoip.dat"),
  geosite: jsDelivrUrl("Loyalsoldier/v2ray-rules-dat@release/geosite.dat"),
  mmdb: jsDelivrUrl("Loyalsoldier/geoip@release/Country.mmdb"),
  asn: jsDelivrUrl("Loyalsoldier/geoip@release/GeoLite2-ASN.mmdb"),
};

const countriesMeta = {
  香港: {
    pattern: "(?i)香港|港|HK|hk|Hong Kong|HongKong|hongkong|🇭🇰",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Hong_Kong.png",
  },
  澳门: {
    pattern: "(?i)澳门|MO|Macau|🇲🇴",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Macao.png",
  },
  台湾: {
    pattern: "(?i)台|新北|彰化|TW|Taiwan|🇹🇼",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Taiwan.png",
  },
  新加坡: {
    pattern: "(?i)新加坡|坡|狮城|SG|Singapore|🇸🇬",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Singapore.png",
  },
  日本: {
    pattern: "(?i)日本|川日|东京|大阪|泉日|埼玉|沪日|深日|JP|Japan|🇯🇵",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Japan.png",
  },
  韩国: {
    pattern: "(?i)KR|Korea|KOR|首尔|韩|韓|🇰🇷",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Korea.png",
  },
  美国: {
    pattern: "(?i)美国|美|US|United States|🇺🇸",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/United_States.png",
  },
  加拿大: {
    pattern: "(?i)加拿大|Canada|CA|🇨🇦",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Canada.png",
  },
  英国: {
    pattern: "(?i)英国|United Kingdom|UK|伦敦|London|🇬🇧",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/United_Kingdom.png",
  },
  澳大利亚: {
    pattern: "(?i)澳洲|澳大利亚|AU|Australia|🇦🇺",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Australia.png",
  },
  德国: {
    pattern: "(?i)德国|德|DE|Germany|🇩🇪",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Germany.png",
  },
  法国: {
    pattern: "(?i)法国|法|FR|France|🇫🇷",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/France.png",
  },
  俄罗斯: {
    pattern: "(?i)俄罗斯|俄|RU|Russia|🇷🇺",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Russia.png",
  },
  泰国: {
    pattern: "(?i)泰国|泰|TH|Thailand|🇹🇭",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Thailand.png",
  },
  印度: {
    pattern: "(?i)印度|IN|India|🇮🇳",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/India.png",
  },
  马来西亚: {
    pattern: "(?i)马来西亚|马来|MY|Malaysia|🇲🇾",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Malaysia.png",
  },
};

function parseBool(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.toLowerCase() === "true" || value === "1";
  return false;
}

// 节点去重与重名修复：
// 1. 完全相同的节点（除 name 外）只保留一份；
// 2. 不同入口但订阅给了相同 name 时，追加 #2/#3，避免 Clash/Mihomo
//    把多个节点视为同一个代理；
// 3. 保留不同入口，不因重名误删真实节点。
function stableSerialize(value) {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((key) => key !== "name")
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function normalizeAndDeduplicateProxies(proxies) {
  const result = [];
  const fingerprints = new Set();
  const usedNames = new Set();
  const nameCounts = new Map();

  for (const [index, original] of (proxies || []).entries()) {
    if (!original || typeof original !== "object") continue;

    const proxy = { ...original };
    // 订阅可能携带指向外部策略组的 dialer-proxy；若当前转换未启用
    // landing/dialer，就移除悬空引用，否则 Mihomo 会拒绝整份配置。
    if (proxy["dialer-proxy"] && !isDialerEnabled()) {
      delete proxy["dialer-proxy"];
    }

    // VLESS Reality uses TCP by default. Some Mihomo builds reject the
    // explicit network field emitted by subscription converters, so keep the
    // source node shape and omit only this redundant value.
    if (
      String(proxy.type || "").toLowerCase() === "vless" &&
      proxy["reality-opts"] &&
      String(proxy.network || "").toLowerCase() === "tcp"
    ) {
      delete proxy.network;
    }

    const fingerprint = stableSerialize(proxy);
    if (fingerprints.has(fingerprint)) continue;
    fingerprints.add(fingerprint);

    const baseName = String(proxy.name || `节点-${index + 1}`).trim() || `节点-${index + 1}`;
    let count = (nameCounts.get(baseName) || 0) + 1;
    let name = count === 1 ? baseName : `${baseName} #${count}`;
    while (usedNames.has(name)) {
      count += 1;
      name = `${baseName} #${count}`;
    }
    nameCounts.set(baseName, count);
    usedNames.add(name);
    proxy.name = name;
    result.push(proxy);
  }

  return result;
}

function normalizeForStash(config) {
  const stashConfig = { ...config };
  stashConfig.proxies = (stashConfig.proxies || []).map((original) => {
    const proxy = { ...original };
    const type = String(proxy.type || "").toLowerCase();
    if (type === "hysteria2" && proxy.auth === undefined && proxy.password !== undefined) {
      proxy.auth = proxy.password;
      delete proxy.password;
    }
    if (type === "vless" && proxy.sni === undefined && proxy.servername !== undefined) {
      proxy.sni = proxy.servername;
      delete proxy.servername;
    }
    if (type === "vless") {
      delete proxy.encryption;
      delete proxy.alterId;
      delete proxy.cipher;
    }
    return proxy;
  });

  const names = stashConfig.proxies.map((proxy) => proxy.name).filter(Boolean);
  stashConfig["proxy-groups"] = (stashConfig["proxy-groups"] || [])
    .filter((group) => group.name !== "GLOBAL")
    .map((group) => {
      const next = { ...group };
      if (next["include-all"]) {
        const pattern = String(next.filter || "");
        let matcher = null;
        try { matcher = pattern ? new RegExp(pattern.replace(/^\(\?i\)/, ""), "i") : null; } catch {}
        next.proxies = names.filter((name) => !matcher || matcher.test(name));
      }
      delete next["include-all"];
      delete next.filter;
      delete next["exclude-filter"];
      return next;
    });

  stashConfig["rule-providers"] = Object.fromEntries(
    Object.entries(stashConfig["rule-providers"] || {})
      .filter(([name]) => name !== "UserRules")
      .map(([name, provider]) => {
        const next = { ...provider };
        delete next.type;
        return [name, next];
      }),
  );
  stashConfig.rules = (stashConfig.rules || [])
    .filter((rule) => !String(rule).startsWith("RULE-SET,UserRules,"));
  if (!stashConfig.rules.includes("DOMAIN-KEYWORD,trinasolar,直连")) {
    stashConfig.rules.splice(2, 0, "DOMAIN-KEYWORD,trinasolar,直连");
  }
  // Stash supports a native `dns` block. Keep the custom DoH as primary and
  // use public DoH services as fallback instead of relying on app defaults.
  stashConfig.dns = {
    enable: true,
    "default-nameserver": publicDns,
    nameserver: foreignDns,
    "nameserver-policy": nameserverPolicy,
    fallback: fallbackDns,
    "fallback-filter": { geoip: false },
  };
  delete stashConfig.sniffer;
  delete stashConfig.ipv6;
  delete stashConfig["geodata-mode"];
  delete stashConfig["geox-url"];
  return stashConfig;
}

function rewriteGithubUrls(value) {
  if (typeof value === "string") {
    return value
      .replace(/https:\/\/cdn\.jsdelivr\.net\/gh\/([^/]+\/[^@/]+)@([^/]+)\/(\S+)/g, "https://gh.mondays.kdns.fr/raw.githubusercontent.com/$1/$2/$3")
      .replaceAll("https://cdn.jsdelivr.net/gh/", "https://gh.mondays.kdns.fr/raw.githubusercontent.com/")
      .replaceAll("https://gh-proxy.com/https://raw.githubusercontent.com/", "https://gh.mondays.kdns.fr/raw.githubusercontent.com/");
  }
  if (Array.isArray(value)) return value.map(rewriteGithubUrls);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewriteGithubUrls(item)]));
  }
  return value;
}

function hasLowCost(config) {
  const proxies = config["proxies"] || [];
  const lowCostRegex = new RegExp(/0\.[0-5]|低倍率|省流|大流量|实验性/, "i");
  for (const proxy of proxies) {
    if (lowCostRegex.test(proxy.name)) return true;
  }
  return false;
}

function parseCountries(config) {
  const proxies = config.proxies || [];

  const countryCounts = Object.create(null);

  const compiledRegex = {};
  for (const [country, meta] of Object.entries(countriesMeta)) {
    compiledRegex[country] = new RegExp(meta.pattern.replace(/^\(\?i\)/, ""), "i");
  }

  for (const proxy of proxies) {
    const name = proxy.name || "";
    // 链式落地节点（自定义/注入的）与名称匹配落地正则的节点都不参与国家分组计数。
    if (chainNodeNameSet.has(name) || landingRegex.test(name)) continue;

    for (const [country, regex] of Object.entries(compiledRegex)) {
      if (regex.test(name)) {
        countryCounts[country] = (countryCounts[country] || 0) + 1;
        break;
      }
    }
  }

  const result = [];
  for (const [country, count] of Object.entries(countryCounts)) {
    result.push({ country, count });
  }
  return result;
}

function buildCountryProxyGroups(countryList) {
  const countryProxyGroups = [];

  for (const country of countryList) {
    if (countriesMeta[country]) {
      const groupName = `${country}节点`;
      const pattern = countriesMeta[country].pattern;

      const groupConfig = {
        name: groupName,
        icon: countriesMeta[country].icon,
        "include-all": true,
        filter: pattern,
        "exclude-filter": landing ? landingFilter : "",
        type: loadBalance ? "load-balance" : "url-test",
      };

      if (!loadBalance) {
        Object.assign(groupConfig, {
          url: "https://cp.cloudflare.com/generate_204",
          interval: 60,
          tolerance: 20,
          lazy: false,
        });
      }

      countryProxyGroups.push(groupConfig);
    }
  }

  return countryProxyGroups;
}

function materializeCountryGroups(groups, proxyNames, excludedNames = []) {
  const excluded = new Set(excludedNames);
  for (const group of groups) {
    const filter = String(group.filter || "").replace(/^\(\?i\)/, "");
    const exclude = String(group["exclude-filter"] || "").replace(/^\(\?i\)/, "");
    let matcher;
    let excludeMatcher;
    try {
      matcher = filter ? new RegExp(filter, "i") : null;
      excludeMatcher = exclude ? new RegExp(exclude, "i") : null;
    } catch {
      continue;
    }
    group.proxies = proxyNames.filter(
      (name) => !excluded.has(name) && matcher?.test(name) && !excludeMatcher?.test(name),
    );
    delete group["include-all"];
    delete group.filter;
    delete group["exclude-filter"];
  }
  return groups.filter((group) => Array.isArray(group.proxies) && group.proxies.length > 0);
}

// 「落地节点」组的显式成员顺序：Socks5 落地 -> 自定义落地节点 -> 订阅中名称匹配的节点。
// 显式列出成员，保证自定义节点即使名字不匹配 landing_regex 也能进入该组，
// 同时默认选中项仍然优先是 Socks5 落地。
function buildLandingGroupMembers(proxyNames) {
  const available = new Set(proxyNames);
  const ordered = [
    ...socksNames,
    ...landingNodeNames,
    ...proxyNames.filter((name) => landingRegex.test(name)),
  ];
  return [...new Set(ordered.filter((name) => available.has(name)))];
}

// 按落地节点名称识别地区（沿用国家组正则），为每个有落地节点的地区生成
// 「落地到X」选择组。dialer 模式下这些组会直接作为下游策略组的地区入口；
// 识别不出地区的节点（例如只叫 Socks5-落地）仍只保留在「落地节点」组。
function buildLandingRegionGroups(landingGroupMembers) {
  const matchers = Object.entries(countriesMeta).map(([country, meta]) => {
    const alternatives = meta.pattern
      .replace(/^\(\?i\)/, "")
      .split("|")
      .map((alt) => {
        // 纯英文/数字的地区简称（如 AU、US、MY）要求是独立词，避免把
        // MyH2 这类普通节点名误判成马来西亚。中文和国旗不受此限制。
        if (/^[A-Za-z0-9 ]+$/.test(alt)) {
          return `(?:^|[^A-Za-z0-9])${alt}(?:$|[^A-Za-z0-9])`;
        }
        return alt;
      });
    return {
      country,
      regex: new RegExp(alternatives.join("|"), "i"),
      icon: meta.icon,
    };
  });
  const membersByCountry = new Map();
  for (const name of landingGroupMembers) {
    const match = matchers.find(({ regex }) => regex.test(name));
    if (!match) continue;
    if (!membersByCountry.has(match.country)) membersByCountry.set(match.country, []);
    membersByCountry.get(match.country).push(name);
  }
  return matchers
    .filter(({ country }) => membersByCountry.has(country))
    .map(({ country, icon }) => ({
      name: `落地到${country}`,
      icon,
      type: "select",
      proxies: membersByCountry.get(country),
    }));
}

function buildProxyGroups({
  countryList,
  countryProxyGroups,
  cfProxies,
  proxies,
  lowCost,
  defaultProxies,
  defaultProxiesDirect,
  defaultSelector,
  defaultFallback,
  landingGroupMembers = [],
  landingRegionGroups = [],
  relayChainEnabled = false,
  landingDirect = false,
}) {
  const hasTW = countryList.includes("台湾");
  const hasHK = countryList.includes("香港");
  const hasUS = countryList.includes("美国");

  const relayEnabled = isRelayEnabled();

  const relayNames = chainNodeNames.map((_, index) =>
    chainNodeNames.length === 1 ? relayGroupName : `${relayGroupName}-${index + 1}`,
  );
  // dialer 模式不再生成「链式代理」中转组，直接把「落地节点」和各地区「落地到X」
  // 放进下游策略组；relay 兼容模式继续用「链式代理」relay 组。
  const chainEntryProxies = relayChainEnabled
    ? ["链式代理"]
    : landingDirect
      ? ["落地节点", ...landingRegionGroups.map((group) => group.name)]
      : [];
  const usesFrontProxy = chainEntryProxies.length > 0 ||
    proxies.some((proxy) => proxy["dialer-proxy"] === "前置代理");
  const proxiesPreferChain = [...new Set([...chainEntryProxies, ...defaultProxies])];
  const availableCountryGroups = countryList.map((country) => `${country}节点`);

  // 链式出口经前置代理拨号，前置代理不能回到以链式出口为首选的手动组。
  const frontProxySelector = availableCountryGroups.length
    ? availableCountryGroups
    : usesFrontProxy
      ? [...proxies.filter((proxy) => !chainNodeNameSet.has(proxy.name) && !proxy["dialer-proxy"]).map((proxy) => proxy.name), "DIRECT"]
      : ["手动选择", "DIRECT"];

  // AI 分组默认使用美国节点，不直接包含「香港节点」前置组；
  // 落地入口与原「链式代理」一致：直接显示「落地节点」和所有地区组。
  const aiExcludedGroups = new Set([
    "美国节点",
    "香港节点",
    "选择节点",
    "手动选择",
    "直连",
    "DIRECT",
  ]);
  const aiProxies = [
    ...(hasUS ? ["美国节点"] : []),
    ...proxiesPreferChain.filter((name) => !aiExcludedGroups.has(name)),
  ];

  const cfOption = cfProxies.length ? ["CF节点"] : [];

  return [
    {
      name: "选择节点",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Proxy.png",
      type: "select",
      proxies: defaultSelector,
    },
    cfProxies.length
      ? {
          name: "CF节点",
          icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Cloudflare.png",
          type: "url-test",
          url: "https://cp.cloudflare.com/generate_204",
          interval: 60,
          tolerance: 20,
          lazy: false,
          proxies: cfProxies,
        }
      : null,
    {
      name: "手动选择",
      icon: "https://cdn.jsdelivr.net/gh/shindgewongxj/WHATSINStash@master/icon/select.png",
      type: "select",
      ...(chainEntryProxies.length
        ? { proxies: [...new Set([...chainEntryProxies, ...proxies.map((proxy) => proxy.name)])] }
        : { "include-all": true }),
    },

    // landing 模式：第一跳（前置代理）与落地节点分组。
    // 落地节点组显式列出成员，顺序为 Socks5 落地 -> 自定义落地 -> 订阅中匹配的节点。
    landing
      ? {
          name: "前置代理",
          icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Route.png",
          type: "select",
          proxies: frontProxySelector,
        }
      : null,
    landing && landingGroupMembers.length
      ? {
          name: "落地节点",
          icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Airport.png",
          type: "select",
          proxies: landingGroupMembers,
        }
      : null,

    // relay 兼容模式：使用 relay 组显式串联「前置代理」和「落地节点」。
    // dialer 模式不生成「链式代理」组：下游策略组直接使用「落地节点」
    // 与各「落地到X」地区组。
    relayChainEnabled
      ? {
          name: "链式代理",
          icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Route.png",
          type: "relay",
          proxies: ["前置代理", "落地节点"],
        }
      : null,

    // dialer 各地区落地选择组，直接挂在 AI/Google/选择节点等策略组中。
    ...landingRegionGroups,

    // 兼容：每个显式配置的落地节点单独生成 relay 组，避免多个落地被错误串成多跳链路。
    ...(relayEnabled
      ? chainNodeNames.map((name, index) => ({
          name: chainNodeNames.length === 1 ? relayGroupName : `${relayGroupName}-${index + 1}`,
          icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Route.png",
          type: "relay",
          proxies: ["前置代理", name],
        }))
      : []),
    {
      name: "故障转移",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Bypass.png",
      type: "fallback",
      url: "https://cp.cloudflare.com/generate_204",
      proxies: defaultFallback,
      interval: 180,
      tolerance: 20,
      lazy: false,
    },
    {
      name: "静态资源",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Cloudflare.png",
      type: "select",
      proxies: defaultProxies,
    },
    {
      name: "AutoDirect",
      icon: "https://cdn.jsdelivr.net/gh/xiaochou164/override-rules@master/icons/AutoDirect.png",
      type: "select",
      proxies: ["直连"],
    },
    {
      name: "钱包/银行",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Direct.png",
      type: "select",
      proxies: ["直连", "选择节点", ...cfOption, "手动选择"],
    },

    {
      name: "AI",
      icon: "https://cdn.jsdelivr.net/gh/powerfullz/override-rules@master/icons/chatgpt.png",
      type: "select",
      proxies: [...aiProxies, "手动选择"],
    },

    {
      name: "Google",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Google.png",
      type: "select",
      proxies: proxiesPreferChain,
    },

    {
      name: "Telegram",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Telegram.png",
      type: "select",
      proxies: defaultProxies,
    },
    {
      name: "YouTube",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/YouTube.png",
      type: "select",
      proxies: defaultProxies,
    },
    {
      name: "X",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Twitter.png",
      type: "select",
      proxies: hasUS
        ? ["美国节点", ...defaultProxies.filter((name) => name !== "美国节点")]
        : defaultProxies,
    },
    {
      name: "Bilibili",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/bilibili.png",
      type: "select",
      proxies: hasTW && hasHK ? ["直连", "台湾节点", "香港节点", ...cfOption] : defaultProxiesDirect,
    },
    {
      name: "Netflix",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Netflix.png",
      type: "select",
      proxies: defaultProxies,
    },
    {
      name: "SSH(22端口)",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Server.png",
      type: "select",
      proxies: ["直连", "故障转移", ...availableCountryGroups, ...cfOption, "手动选择", "选择节点"],
    },
    {
      name: "直连",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Direct.png",
      type: "select",
      proxies: ["DIRECT", "选择节点"],
    },
    {
      name: "广告拦截",
      icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/AdBlack.png",
      type: "select",
      proxies: ["REJECT", "直连"],
    },
    lowCost
      ? {
          name: "低倍率节点",
          icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Lab.png",
          type: "url-test",
          url: "https://cp.cloudflare.com/generate_204",
          "include-all": true,
          filter: "(?i)0\\.[0-5]|低倍率|省流|大流量|实验性",
        }
      : null,
    ...countryProxyGroups,
  ].filter(Boolean);
}

function main(config) {
  // 只保留节点，但先去除完全重复项并修复重复名称。
  // 不直接复用上游订阅的 proxy-groups/rules，由本脚本统一生成。
  config = { proxies: normalizeAndDeduplicateProxies(config.proxies) };

  // 注入 SOCKS5 落地节点（兼容单节点参数，并支持 socks_nodes 多节点）
  for (const socksNode of socksNodes) {
    config.proxies = config.proxies || [];
    const exists = config.proxies.some((p) => p && p.name === socksNode.name);
    if (exists) continue;

    const node = {
      name: socksNode.name,
      type: "socks5",
      server: socksNode.host,
      port: socksNode.port,
      udp: true,
    };

    // 表示“连接落地 Socks5 的这一步，通过前置代理去拨号建立连接”。
    if (isDialerEnabled()) node["dialer-proxy"] = "前置代理";
    if (socksNode.user) node.username = socksNode.user;
    if (socksNode.pass) node.password = socksNode.pass;
    config.proxies.push(node);
  }

  // 注入自定义落地节点（landing_nodes）：任意协议、完整字段透传。
  // 与 socks_nodes 相同，遇到同名节点时跳过，避免产生重名代理。
  for (const landingNode of landingNodes) {
    config.proxies = config.proxies || [];
    if (config.proxies.some((p) => p && p.name === landingNode.name)) continue;

    const node = { ...landingNode };
    // 自定义落地节点同样作为链式第二跳，默认经前置代理拨号。
    // 若调用方显式提供了 dialer-proxy，则保留调用方的配置。
    if (isDialerEnabled() && node["dialer-proxy"] === undefined) {
      node["dialer-proxy"] = "前置代理";
    }
    config.proxies.push(node);
  }

  const countryInfo = parseCountries(config);
  const lowCost = hasLowCost(config);
  const proxyNames = config.proxies.map((proxy) => proxy.name);
  const cfProxies = proxyNames.filter((name) => /^(?:CF(?:电信优选|[\s_-])|Cloudflare\b)/i.test(name));
  const landingGroupMembers = landing ? buildLandingGroupMembers(proxyNames) : [];
  const hasLandingGroup = landing && landingGroupMembers.length > 0;

  // dialer 模式直接在策略组中暴露「落地节点」和「落地到X」地区组；
  // relay 兼容模式仍使用「链式代理」relay 组。两者都要求存在落地节点。
  const landingDirect = hasLandingGroup && isDialerEnabled();
  const relayChainEnabled = hasLandingGroup && isRelayEnabled();
  const landingRegionGroups = landingDirect ? buildLandingRegionGroups(landingGroupMembers) : [];
  const regionGroupNames = landingRegionGroups.map((group) => group.name);

  // dialer 模式下，所有可能出现在「落地节点」组里的节点都需要带上
  // dialer-proxy: 前置代理，这样无论直接选中「落地节点」还是「落地到X」
  // 地区组，都会先经过「前置代理」再去连接落地节点。
  // 显式配置了 dialer-proxy 的节点保持原样（例如自定义 landing_nodes）。
  if (landingDirect) {
    const landingMemberSet = new Set(landingGroupMembers);
    for (const proxy of config.proxies) {
      if (landingMemberSet.has(proxy.name) && proxy["dialer-proxy"] === undefined) {
        proxy["dialer-proxy"] = "前置代理";
      }
    }
  }

  const initialLists = buildBaseLists({
    landing: hasLandingGroup,
    chainGroup: relayChainEnabled,
    landingDirect,
    regionGroupNames,
    lowCost,
    countryInfo,
  });
  const initialCountryList = initialLists.countryGroupNames;

  let countryProxyGroups = materializeCountryGroups(
    buildCountryProxyGroups(initialCountryList.map((n) => n.replace(/节点$/, ""))),
    proxyNames,
    chainNodeNames,
  );
  const usableCountryNames = countryProxyGroups.map((group) => group.name);
  const { defaultProxies, defaultProxiesDirect, defaultSelector, defaultFallback } =
    buildBaseLists({
      landing: hasLandingGroup,
      chainGroup: relayChainEnabled,
      landingDirect,
      regionGroupNames,
      lowCost,
      countryInfo,
      countryNames: usableCountryNames,
      hasCF: cfProxies.length > 0,
    });

  const proxyGroups = buildProxyGroups({
    countryList: usableCountryNames.map((n) => n.replace(/节点$/, "")),
    countryProxyGroups,
    cfProxies,
    proxies: config.proxies,
    lowCost,
    defaultProxies,
    defaultProxiesDirect,
    defaultSelector,
    defaultFallback,
    landingGroupMembers,
    landingRegionGroups,
    relayChainEnabled,
    landingDirect,
  });

  const globalProxies = proxyGroups.map((item) => item.name);

  proxyGroups.push({
    name: "GLOBAL",
    icon: "https://cdn.jsdelivr.net/gh/Koolson/Qure@master/IconSet/Color/Global.png",
    "include-all": true,
    type: "select",
    proxies: globalProxies,
  });

  if (fullConfig)
    Object.assign(config, {
      "mixed-port": 7890,
      "redir-port": 7892,
      "tproxy-port": 7893,
      "routing-mark": 7894,
      "allow-lan": true,
      ipv6: ipv6Enabled,
      mode: "rule",
      "unified-delay": true,
      "tcp-concurrent": true,
      "find-process-mode": "off",
      "log-level": "info",
      "geodata-loader": "standard",
      "external-controller": ":9999",
      "disable-keep-alive": !keepAliveEnabled,
      profile: { "store-selected": true },
    });

  Object.assign(config, {
    "proxy-groups": proxyGroups,
    "rule-providers": ruleProviders,
    rules: rules,
    sniffer: snifferConfig,
    dns: fakeIPEnabled ? dnsConfig2 : dnsConfig,
    ipv6: ipv6Enabled,
    "geodata-mode": true,
    "geox-url": geoxURL,
    ...(stashTarget ? {} : { tun: tailscaleTun }),
  });

  return rewriteGithubUrls(stashTarget ? normalizeForStash(config) : config);
}
