## xiaochou164 的覆写规则仓库

此处存放我用于 Mihomo/Substore 的覆写规则（**不建议用于 Stash**），Inspired by [mihomo-party-org/override-hub](https://github.com/mihomo-party-org/override-hub) 内的 ACL4SSR，具有以下优点：

- 集成 [SukkaW/Surge](https://github.com/SukkaW/Surge) 和 [Cats-Team/AdRules](https://github.com/Cats-Team/AdRules) 规则
- 新增 E-Hentai、TikTok、加密货币等分流规则
- 移除冗余规则集
- 引入 [Loyalsoldier/v2ray-rules-dat](https://github.com/Loyalsoldier/v2ray-rules-dat) GeoSite/GeoIP
- 针对 IP 规则添加 `no-resolve` 参数，避免不必要的本地 DNS 解析，提升上网速度
- JS 格式覆写现已实现节点国家动态识别与分组，自动为实际存在的各国家/地区节点生成对应代理组，节点变动时分组自动变化，省心省力。例如：你的订阅没有韩国的节点，则最终生成的配置中「韩国节点」这个代理组就不会出现。

谨此声明：本覆写规则为本人自用，现特此公开分享于公共平台。在未有回馈意见的情况下，自然优先满足个人需求及修正自己发现的问题。如有高见，欢迎 PR。

### 使用方法

**Clash Party/Sparkle**

1. 推荐直接使用 JS 动态覆写：`https://raw.githubusercontent.com/xiaochou164/override-rules/refs/heads/main/convert.js`
2. 打开 Clash Party → 左侧「覆写」→ 粘贴上述链接导入。
3. 打开「订阅管理」→ 目标订阅右上角三个点 → 「编辑信息」→ 选择该覆写脚本 → 保存。
4. Clash Party 不支持给脚本传入参数，如果需要传入参数，请使用集成的 Substore。

需要注意，Clash Party 在默认设置下还会接管 DNS 和 SNI（域名嗅探），需要手动在设置中关闭「控制 DNS 设置」和「控制域名嗅探」两个选项。

**SubStore**

参考[最速 Substore 订阅管理指南](https://blog.l3zc.com/2025/03/clash-subscription-convert/)。

2025/06/17 更新：新增 JavaScript 格式覆写，支持传入参数，更易于维护，已经成为首选方式。例如，启用适用于 Mihomo、Stash、Clash Verge Rev 的链式代理：

```text
https://raw.githubusercontent.com/xiaochou164/override-rules/refs/heads/main/convert.js#landing=true&dialer=true&relay=false

如果目标客户端是 Stash iOS，增加 `stash=true`：

```text
https://raw.githubusercontent.com/xiaochou164/override-rules/refs/heads/main/convert.js#stash=true&landing=true&dialer=true&relay=false
```

该模式会把 Hysteria2 的 `password` 映射为 `auth`、把 VLESS 的 `servername` 映射为 `sni`，展开 `include-all` 策略组，移除 Stash 不需要的 Mihomo 专用字段，并跳过格式不兼容的 `UserRules` provider。

如果使用 Sub-Store 的参数设置，可以传入 Socks5 落地参数：`socks_host`、`socks_port`，可选传入 `socks_user`、`socks_pass`、`socks_name`；不传时则由订阅中匹配 `landing_regex` 的节点作为落地候选（在「落地节点」组里选择）。

传入多个参数时，用`&`分隔，例如`landing=true&dialer=true&relay=false`。

目前支持的参数：

- `loadbalance`: 启用负载均衡 (默认false)
- `landing`: 启用落地节点功能 (默认false)
- `dialer` / `relay`: 链式代理实现方式，默认 `dialer=true`、`relay=false`（详见下文）
- `landing_nodes`: 自定义任意协议的落地节点 JSON，详见“[自定义任意协议的落地节点](#自定义任意协议的落地节点landing_nodes)”
- `landing_regex`: 自定义落地节点识别正则，详见“[自定义落地节点识别](#自定义落地节点识别landing_regex)”
- `ipv6`: 启用 IPv6 支持 (默认false)
- `full`：生成完整配置（默认false，用于纯内核启动）
- `keepalive`: 启用 TCP Keep Alive（默认 false）[^fn2]
- `fakeip`：DNS 增强模式使用`fake-ip`而不是`redir-host`（默认false）

[^fn2]: 无特殊需求不要启用，否则会造成[移动设备异常耗电问题](https://github.com/vernesong/OpenClash/issues/2614)。

**Clash Verge 系**

直接复制需要的 YAML 格式覆写粘贴到覆写规则部分（无法自动更新）。

### 关于各 Mihomo 客户端覆盖 GeoIP/GeoSite 下载地址的说明

这覆写规则大量引用了 Loyalsoldier/v2ray-rules-dat，大多数 Mihomo 客户端都会覆写 GeoIP/GeoSite 数据库资源链接，为了获得更好的分流体验，建议手动修改客户端内的覆写设置。以 Mihomo Party 为例，点击侧栏中的「外部资源」，分别将资源链接替换为以下值：

| 项目           | 链接                                                                           |
| -------------- | ------------------------------------------------------------------------------ |
| GeoIP 数据库   | `https://cdn.jsdelivr.net/gh/Loyalsoldier/v2ray-rules-dat@release/geoip.dat`   |
| GeoSite 数据库 | `https://cdn.jsdelivr.net/gh/Loyalsoldier/v2ray-rules-dat@release/geosite.dat` |
| MMDB 数据库    | `https://cdn.jsdelivr.net/gh/Loyalsoldier/geoip@release/Country.mmdb`          |
| ASN 数据库     | `https://cdn.jsdelivr.net/gh/Loyalsoldier/geoip@release/GeoLite2-ASN.mmdb`     |

### 关于部分特殊代理组的说明

**静态资源**：这代理组包含所有常见静态资源 CDN 域名、对象存储域名。大部分网站的静态资源（如图片、视频、音频、字体、JS、CSS）都有独立域名、不设置风控措施、不设置鉴权，这些静态资源可以使用 IP 不一定干净（例如 IDC 类 IP）、但是带宽更大、延时更低、而且有和大部分主流 CDN（如 Cloudflare、Akamai、Fastly、EdgeCast）在 IXP 有互联的网络出口。一般就实践经验来看，在正常上网中这部分域名产生的流量占据约 70% 左右。如果你在使用商业性质的远端策略服务提供商、且该服务上提供了低倍率节点，你可以将这部分域名分流至低倍率节点以节省流量。[^fn1]

[^fn1]: 来源：[我有特别的 Surge 配置和使用技巧](https://blog.skk.moe/post/i-have-my-unique-surge-setup/)

~~**Play 商店修复**：这代理组用于修复国行设备因使用`services.googleapis.cn`域名导致的 Google Play 下载应用时的「等待中…」问题，如果使用默认的「全球直连」问题依旧，则将其切换到「节点选择」即可。使用「全球直连」代理组时，Play 商店会从国内的 CDN 下载内容。详见：[「Google Play 商店的国内 CDN：从密码学入门到分流策略优化」](https://blog.l3zc.com/2025/03/chinese-cdn-used-by-playstore/)。~~

~~**Steam 修复**： 这代理组用于让 Steam 客户端调用国内 CDN 及 P2P 网络下载，节省大量流量。如果需要代理 Steam 所有的下载请求，将其设置为「节点选择」即可。~~

Play 商店修复和 Steam	修复代理组已经默认直连，又省流量又快，Why not?

### 关于链式代理的说明

本仓库默认使用 Mihomo/Stash 推荐的 `dialer-proxy` 实现链式代理，并默认关闭已弃用的 `relay` 策略组。推荐使用：

```text
convert.js#landing=true&dialer=true&relay=false
```

使用 Sub-Store 时，单个落地节点可以继续使用 `socks_host`、`socks_port`、`socks_user`、`socks_pass`、`socks_name`。如果需要多个落地节点，改用 `socks_nodes`，值为 JSON 数组：

```json
[
  {"name":"Socks5-落地-香港","host":"hk.example.com","port":45678,"user":"user1","pass":"pass1"},
  {"name":"Socks5-落地-日本","host":"jp.example.com","port":45678,"user":"user2","pass":"pass2"}
]
```

每个通过 `socks_host` / `socks_nodes` 注入的 Socks5 落地节点都会自动设置 `dialer-proxy: "前置代理"`，并加入「落地节点」组。dialer 模式下，AI/Google 等策略组会直接提供「落地节点」和各地区「落地到X」入口，不再需要经过「链式代理」中转组。

#### 落地地区入口与 relay 兼容

开启 `landing=true` 且使用 dialer 模式（默认）时：

- **不再生成「链式代理」组**。AI、Google、选择节点、手动选择，以及使用默认候选列表的静态资源、Telegram、YouTube、X、Netflix 等分组会直接列出「落地节点」和「落地到X」地区组。
- **地区入口**：根据落地节点名称自动识别地区，为每个有落地节点的地区生成「落地到美国」「落地到日本」「落地到澳大利亚」「落地到台湾」等 `select` 组。选中某个地区组后，链路为 `前置代理` → 该地区组当前选中的落地节点；进入该地区组还可以进一步选择具体落地节点。识别不出地区的节点（例如只叫 `Socks5-落地`）仍只保留在「落地节点」组。
- 所有会进入「落地节点」组的节点都会自动带上 `dialer-proxy: "前置代理"`，因此无论直接选「落地节点」还是地区组，都会先经过前置代理。
- 「故障转移」仍以「落地节点」为首选；Google 的首选入口变为「落地节点」（默认链路等价于原来的「链式代理 → 落地节点」），AI 仍默认美国节点。
- AI 继续不走香港：AI 中不直接显示「落地节点」和「落地到香港」，只显示其他地区入口（如 `落地到美国`、`落地到日本`、`落地到澳大利亚`、`落地到台湾`）。
- 如果想完全不启用链式，传入 `dialer=false&relay=false`，此时不会生成地区组，也不会给落地节点添加 `dialer-proxy`。

**relay 兼容模式**：传入 `relay=true` 时仍生成「链式代理」relay 组，显式串联「前置代理」和「落地节点」；下游分组继续以「链式代理」作为入口。

#### 自定义任意协议的落地节点（landing_nodes）

除了 Socks5，还可以用 `landing_nodes` 传入任意协议、任意字段的落地节点。值为 JSON 数组（也支持单个对象，或对应的 JSON 字符串），每个节点必须包含 `name`、`type`、`server`、`port`，其余字段（`cipher`、`uuid`、`tls`、`ws-opts`、`skip-cert-verify` 等）原样透传：

```json
[
  {"name":"香港家宽","type":"trojan","server":"hk.example.com","port":443,"password":"secret","sni":"hk.example.com","udp":true},
  {"name":"日本住宅","type":"vmess","server":"jp.example.com","port":443,"uuid":"uuid","alterId":0,"cipher":"auto","tls":true}
]
```

- 开启 `landing=true` 且 `dialer=true` 时，这些节点会自动加上 `dialer-proxy: "前置代理"`；如果节点自身已显式填写 `dialer-proxy`，则保留你的配置；
- 自定义节点即使名字不匹配 `landing_regex`，也会进入「落地节点」策略组；
- 与订阅节点同名时跳过，不会覆盖订阅里的节点；
- `relay=true` 时，除了「链式代理」relay 组之外，每个显式配置的落地节点仍会各生成一个 `链式-落地-N` relay 组（只有一个落地节点时仍叫 `链式-落地`），用于兼容。

#### 自定义落地节点识别（landing_regex）

订阅中的节点默认按以下规则识别为落地节点：

```text
(?i)家宽|家庭|家庭宽带|商宽|商业宽带|星链|Starlink|落地
```

可以通过 `landing_regex` 修改（也可写作别名 `landing_filter`），例如只识别家宽和住宅：

```text
landing_regex=家宽|住宅
```

> 通过 URL 传参时记得对中文和 `|` 做 URL 编码；在 Sub-Store 的参数设置里直接填写即可。

- 名称匹配的订阅节点会自动加入「落地节点」策略组，并从国家组中排除；
- 在 `landing=true&dialer=true` 时，订阅中匹配的落地节点也会自动添加 `dialer-proxy: "前置代理"`，这样直接选择「落地节点」或任一地区组都能走前置 → 落地（此前只有 `日本家宽` 有单独的自动链式兼容）。不想要自动 dialer-proxy 时可改用 `relay=true`（走 relay 组）；要完全不链式则使用 `dialer=false&relay=false`；
- 「落地节点」组成员顺序为：`socks_host`/`socks_nodes` 注入的 Socks5 → `landing_nodes` 自定义节点 → 订阅中名称匹配的节点。所以默认出口仍然是第一个 Socks5 落地；没有 Socks5 时才以第一个自定义落地节点为默认。

如需兼容仍依赖 Clash Meta `relay` 策略组的旧客户端，可显式使用 `relay=true`。此时会额外生成新的「链式代理」relay 组（跟随「落地节点」组选择），并保留每个显式配置落地节点的「链式-落地」relay 组：

```yaml
- name: 链式代理
  type: relay
  proxies:
    - 前置代理
    - 落地节点

- name: 链式-落地
  type: relay
  proxies:
    - 前置代理
    - Socks5-落地
```

订阅中已有的落地节点如果想手动覆写成链式节点，也可以在原订阅/覆写里手工添加：

```yaml
proxies:
  - name: '香港 HGC NAT 商宽落地'
    type: ss
    server: example.com
    port: 6666
    cipher: aes-256-gcm
    password: goodpassword
    dialer-proxy: "前置代理"
```

### 关于自动生成的 YAML 格式覆写

除了直接引用 convert.js 动态覆写，你也可以使用仓库中预先生成好的 YAML 格式覆写——它们都放在 yamls/ 目录里，由 GitHub Actions 在每次推送后自动重新生成、覆盖。适用于诸如 Clash Verge 等不支持 JS 覆写的客户端和转换服务。

文件命名规则：

```
config_lb-{0|1}_landing-{0|1}_ipv6-{0|1}_full-{0|1}_keepalive-{0|1}_fakeip{0|1}.yaml
```

示例（开启 full，其余关闭）：

```
https://raw.githubusercontent.com/xiaochou164/override-rules/refs/heads/main/yamls/config_lb-0_landing-0_ipv6-0_full-1_keepalive-0_fakeip-0.yaml
```

CI 只是套用一份假的`fake_proxies.json`来生成覆写，所以不可能实现 JS 覆写自动根据节点匹配生成对应代理组的功能，只能做出取舍放入常用地区的节点。如果你有条件使用 Substore，并且想要动态识别国家和传参的灵活性，还是推荐使用 JS 覆写。

### 本地生成 YAML 文件

```shell
npm install
npm run generate
```

### Proxy Rules Studio

运行本地工作台：

```shell
npm run workbench
```

在浏览器打开 `http://127.0.0.1:3088/`。使用 `WORKBENCH_PORT` 自定义端口，使用 `WORKBENCH_STATE_DIR` 指定服务端草稿目录。默认草稿文件为 `workbench/.data/studio.json`。配置方案、规则、操作日志和发布快照都随草稿保存。

通过 `WORKBENCH_AUTH_TOKEN` 设置访问密码。HTTP Basic 用户名可任填，密码为该令牌。API 也接受 Bearer 令牌。使用 `WORKBENCH_HOST` 绑定非回环地址时，启动服务需要配置令牌。

工作台提供与 `convert.js` 同源的实际转换接口。提交订阅节点和 SubStore 参数即可得到完整 Mihomo 配置（动态地区组、节点去重、落地节点、规则提供者、DNS、嗅探、Geo 资源及 `full` 核心字段均由仓库中的 `convert.js` 生成）：

```shell
curl -H 'Authorization: Bearer TOKEN' -H 'Content-Type: application/json' \\
  -d '{"config":{"proxies":[{"name":"美国 01","type":"http","server":"example.com","port":443}]},"arguments":{"full":true}}' \\
  http://127.0.0.1:3088/api/compile
```

接口返回 `{ converter: "convert.js", config: ... }`，不会持久化订阅内容；仅接受同源请求或本地调用。工作台同时直接提供最终可调用的 JS 覆写产物：

```text
http://127.0.0.1:3088/convert.js#landing=true&dialer=true&relay=false
```

也可使用 `/api/convert.js`。该文件就是仓库当前 `convert.js` 原文，兼容 SubStore/支持 JS 覆写的客户端；参数通过 URL `#` 片段传入，与 GitHub Raw 链接用法一致。工作台页面的草稿编辑仍可用于管理规则，GitHub 发布和外部通知仍使用原型的模拟流程。
