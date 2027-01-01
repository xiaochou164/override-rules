'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { convert: runConvert } = require('../workbench/convert-runner.js');

// convert-runner 在 vm 沙箱里执行脚本，返回对象来自另一个 realm；
// 统一走一遍 JSON 往返，便于用 deepEqual 做结构比较。
const convert = (config, args) => JSON.parse(JSON.stringify(runConvert(config, args)));

const group = (config, name) => config['proxy-groups'].find((item) => item.name === name);
const node = (config, name) => config.proxies.find((item) => item.name === name);

function ss(name, server = `${name}.example.com`) {
  return { name, type: 'ss', server, port: 443, cipher: 'aes-256-gcm', password: 'secret' };
}

test('VLESS Reality omits redundant TCP network while other VLESS transports are preserved', () => {
  const config = convert({
    proxies: [
      {
        name: '台湾 Reality',
        type: 'vless',
        server: 'tw.example.com',
        port: 443,
        uuid: '00000000-0000-0000-0000-000000000001',
        tls: true,
        flow: 'xtls-rprx-vision',
        network: 'tcp',
        'reality-opts': { 'public-key': 'public-key', 'short-id': 'short-id' },
      },
      {
        name: '日本 WS',
        type: 'vless',
        server: 'jp.example.com',
        port: 443,
        uuid: '00000000-0000-0000-0000-000000000002',
        tls: true,
        network: 'ws',
        'ws-opts': { path: '/ws' },
      },
    ],
  });

  assert.equal(node(config, '台湾 Reality').network, undefined);
  assert.equal(node(config, '日本 WS').network, 'ws');
});

test('proxy server DNS avoids routing DoH through the proxy rules', () => {
  const config = convert({ proxies: [ss('美国 01')] });

  assert.deepEqual(config.dns.nameserver, [
    'https://dns.google/dns-query',
    'https://cloudflare-dns.com/dns-query',
  ]);
  assert.deepEqual(config.dns['proxy-server-nameserver'], [
    '223.5.5.5',
    '223.6.6.6',
    '1.1.1.1',
    '8.8.8.8',
  ]);
  assert.deepEqual(config.dns['direct-nameserver'], [
    'https://dns.alidns.com/dns-query',
    'https://doh.pub/dns-query',
    'https://cloudflare-dns.com/dns-query',
    'https://dns.google/dns-query',
  ]);
  assert.equal(config.dns['direct-nameserver-follow-policy'], true);
  assert.deepEqual(config.dns['nameserver-policy']['+.ts.net'], [
    '100.100.100.100',
    'fd7a:115c:a1e0::53',
  ]);
  assert.deepEqual(config.tun['route-exclude-address'], [
    '100.64.0.0/10',
    '100.100.100.100/32',
    'fd7a:115c:a1e0::/48',
    'fd7a:115c:a1e0::53/128',
  ]);
  assert.deepEqual(config.tun['exclude-interface'], ['Tailscale', 'Tailscale Tunnel']);
  assert.equal(config.rules.includes('IP-CIDR,100.64.0.0/10,DIRECT,no-resolve'), true);
  assert.equal(config.dns['respect-rules'], false);
});

test('默认正则把订阅中的家宽/落地节点放进落地节点组，并直接提供落地地区入口', () => {
  const config = convert(
    {
      proxies: [
        ss('香港 家宽 01'),
        ss('日本家宽'),
        ss('美国 家宽'),
        ss('美国 01'),
        ss('美国 02'),
        ss('美国 03'),
        ss('新加坡 01'),
      ],
    },
    { landing: true, dialer: true, socks_host: '127.0.0.1', socks_port: 1080 },
  );

  const landing = group(config, '落地节点');
  assert.deepEqual(landing.proxies, ['Socks5-落地', '香港 家宽 01', '日本家宽', '美国 家宽']);
  assert.equal(landing['include-all'], undefined);
  assert.equal(landing.filter, undefined);

  // 所有落地成员都带 dialer-proxy：无论直接选「落地节点」还是地区组，都走前置 -> 落地。
  for (const name of landing.proxies) {
    assert.equal(node(config, name)['dialer-proxy'], '前置代理', `${name} 应带上 dialer-proxy`);
  }

  // 家宽节点不参与国家组。
  assert.deepEqual(group(config, '美国节点').proxies, ['美国 01', '美国 02', '美国 03']);

  // dialer 模式不再生成「链式代理」中转组。
  assert.equal(group(config, '链式代理'), undefined);

  // 每个有落地节点的地区生成一个「落地到X」选择组，直接作为策略组入口。
  assert.deepEqual(group(config, '落地到香港').proxies, ['香港 家宽 01']);
  assert.deepEqual(group(config, '落地到日本').proxies, ['日本家宽']);
  assert.deepEqual(group(config, '落地到美国').proxies, ['美国 家宽']);
  assert.equal(group(config, '落地到香港').type, 'select');

  // 故障转移仍以落地节点组为首选；选择节点、Google、AI 直接提供落地地区入口。
  assert.equal(group(config, '故障转移').proxies[0], '落地节点');
  assert.equal(group(config, '选择节点').proxies.includes('落地节点'), true);
  assert.equal(group(config, '选择节点').proxies.includes('落地到美国'), true);
  assert.equal(group(config, '选择节点').proxies.includes('链式代理'), false);
  assert.equal(group(config, 'Google').proxies[0], '落地节点');
  assert.equal(group(config, 'Google').proxies.includes('落地到美国'), true);
  assert.equal(group(config, 'AI').proxies[0], '美国节点');
  assert.equal(group(config, 'AI').proxies.includes('落地到美国'), true);
  assert.equal(group(config, 'AI').proxies.includes('落地到日本'), true);
  assert.equal(group(config, 'AI').proxies.includes('落地节点'), true);
  assert.equal(group(config, 'AI').proxies.includes('落地到香港'), true);
  assert.equal(group(config, 'AI').proxies.includes('链式代理'), false);
  assert.equal(group(config, '静态资源').proxies.includes('落地到美国'), true);
  assert.equal(group(config, '手动选择').proxies[0], '落地节点');
});

test('落地地区组直接作为策略组入口，不再生成链式代理组', () => {
  const proxies = [
    ss('🇺🇸 美国原生真家宽 · CDN'),
    ss('日本原生真家宽 · Reality'),
    ss('AU-落地节点'),
    ss('台湾原生真家宽 · Reality'),
    ss('香港真家宽'),
    ss('🇲🇾 马来西亚家宽'),
    ss('美国 01'),
    ss('美国 02'),
    ss('美国 03'),
  ];
  const config = convert({ proxies }, { landing: true, dialer: true });

  assert.equal(group(config, '链式代理'), undefined);
  assert.deepEqual(group(config, 'Google').proxies.slice(0, 7), [
    '落地节点',
    '落地到香港',
    '落地到台湾',
    '落地到日本',
    '落地到美国',
    '落地到澳大利亚',
    '落地到马来西亚',
  ]);
  assert.deepEqual(group(config, '落地到美国').proxies, ['🇺🇸 美国原生真家宽 · CDN']);
  assert.deepEqual(group(config, '落地到日本').proxies, ['日本原生真家宽 · Reality']);
  assert.deepEqual(group(config, '落地到澳大利亚').proxies, ['AU-落地节点']);
  assert.deepEqual(group(config, '落地到台湾').proxies, ['台湾原生真家宽 · Reality']);
  assert.equal(node(config, 'AU-落地节点')['dialer-proxy'], '前置代理');
});

test('landing_regex 可自定义识别规则，非法正则回退默认规则', () => {
  const proxies = [ss('香港 家宽 01'), ss('新加坡 住宅IP'), ss('residential 01'), ss('美国 01')];

  const custom = convert({ proxies }, { landing: true, landing_regex: '住宅' });
  assert.deepEqual(group(custom, '落地节点').proxies, ['新加坡 住宅IP']);
  assert.equal(node(custom, '新加坡 住宅IP')['dialer-proxy'], '前置代理');
  assert.equal(group(custom, '链式代理'), undefined);
  assert.equal(group(custom, '选择节点').proxies.includes('落地到新加坡'), true);
  assert.equal(group(custom, 'Google').proxies[0], '落地节点');

  const withFlag = convert({ proxies }, { landing: true, landing_regex: '(?i)RESIDENT' });
  assert.deepEqual(group(withFlag, '落地节点').proxies, ['residential 01']);
  assert.equal(node(withFlag, 'residential 01')['dialer-proxy'], '前置代理');

  const fallback = convert({ proxies }, { landing: true, landing_regex: '([' });
  assert.deepEqual(group(fallback, '落地节点').proxies, ['香港 家宽 01']);
});

test('landing_nodes 支持任意协议与完整字段，并进入落地节点组和地区出口', () => {
  const config = convert(
    {
      proxies: [
        ss('香港 01'),
        ss('香港 02'),
        ss('香港 03'),
        ss('美国 01'),
        ss('美国 02'),
        ss('美国 03'),
      ],
    },
    {
      landing: true,
      dialer: true,
      socks_host: '127.0.0.1',
      socks_port: 1080,
      socks_name: '主落地',
      landing_nodes: [
        {
          name: 'HK-Res',
          type: 'trojan',
          server: 'hk-res.example.com',
          port: 443,
          password: 'trojan-secret',
          sni: 'hk-res.example.com',
          udp: true,
          'skip-cert-verify': false,
        },
        {
          name: 'JP-Res',
          type: 'vmess',
          server: 'jp-res.example.com',
          port: 8443,
          uuid: 'uuid-1',
          alterId: 0,
          cipher: 'auto',
          tls: true,
          'ws-opts': { path: '/ws', headers: { Host: 'jp-res.example.com' } },
        },
        {
          name: '手动链路',
          type: 'ss',
          server: 'manual.example.com',
          port: 443,
          cipher: 'aes-128-gcm',
          password: 'p',
          'dialer-proxy': '自定义前置',
        },
        { name: '缺服务器', type: 'ss', port: 443 },
        { name: 'HK-Res', type: 'ss', server: 'dup.example.com', port: 443, cipher: 'aes-128-gcm', password: 'p' },
      ],
    },
  );

  const hk = node(config, 'HK-Res');
  assert.equal(hk.type, 'trojan');
  assert.equal(hk.password, 'trojan-secret');
  assert.equal(hk.udp, true);
  assert.equal(hk['skip-cert-verify'], false);
  assert.equal(hk['dialer-proxy'], '前置代理');

  const jp = node(config, 'JP-Res');
  assert.equal(jp.type, 'vmess');
  assert.equal(jp.port, 8443);
  assert.deepEqual(jp['ws-opts'], { path: '/ws', headers: { Host: 'jp-res.example.com' } });
  assert.equal(jp['dialer-proxy'], '前置代理');

  assert.equal(node(config, '手动链路')['dialer-proxy'], '自定义前置', '显式 dialer-proxy 不应被覆盖');
  assert.equal(node(config, '缺服务器'), undefined);
  assert.equal(config.proxies.filter((item) => item.name === 'HK-Res').length, 1);

  // 顺序：Socks5 -> 自定义落地 -> 订阅匹配节点；地区入口直接挂在策略组中。
  assert.deepEqual(group(config, '落地节点').proxies, ['主落地', 'HK-Res', 'JP-Res', '手动链路']);
  assert.equal(group(config, '链式代理'), undefined);
  assert.deepEqual(group(config, '落地到香港').proxies, ['HK-Res']);
  assert.deepEqual(group(config, '落地到日本').proxies, ['JP-Res']);
  assert.equal(group(config, 'Google').proxies[0], '落地节点');
  assert.equal(group(config, 'AI').proxies.includes('落地到日本'), true);
  assert.equal(group(config, 'AI').proxies.includes('落地节点'), true);
  assert.equal(group(config, 'AI').proxies.includes('落地到香港'), true);
  assert.equal(group(config, 'AI').proxies.includes('链式代理'), false);
  assert.equal(config.proxies.at(-1).name, '手动链路');

  // 自定义节点即使名字匹配国家正则，也不混进国家组。
  assert.deepEqual(group(config, '香港节点').proxies, ['香港 01', '香港 02', '香港 03']);
  assert.deepEqual(group(config, '美国节点').proxies, ['美国 01', '美国 02', '美国 03']);
});

test('只配置 landing_nodes 时也能启用落地，且 JSON 字符串与对象数组均支持', () => {
  const custom = { name: 'HomeExit', type: 'ss', server: 'home.example.com', port: 443, cipher: 'aes-256-gcm', password: 'p' };
  const proxies = [ss('美国 01'), ss('美国 02'), ss('美国 03')];

  for (const landing_nodes of [JSON.stringify([custom]), [custom]]) {
    const config = convert({ proxies }, { landing: true, landing_nodes });
    assert.equal(node(config, 'HomeExit')['dialer-proxy'], '前置代理');
    assert.deepEqual(group(config, '落地节点').proxies, ['HomeExit']);
    assert.equal(group(config, '链式代理'), undefined);
    assert.equal(group(config, 'Google').proxies[0], '落地节点');
    assert.equal(group(config, '选择节点').proxies.includes('落地节点'), true);
    assert.equal(group(config, '前置代理').name, '前置代理');
  }

  const notLanding = convert({ proxies }, { landing: false, landing_nodes: [custom] });
  assert.equal(node(notLanding, 'HomeExit')['dialer-proxy'], undefined);
  assert.equal(group(notLanding, '落地节点'), undefined);
  assert.equal(group(notLanding, '链式代理'), undefined);
});

test('relay 模式提供链式代理 relay 组，并保留每个自定义落地节点的独立 relay 组', () => {
  const custom = { name: 'HomeExit', type: 'ss', server: 'home.example.com', port: 443, cipher: 'aes-256-gcm', password: 'p' };

  const mixed = convert(
    { proxies: [ss('美国 01')] },
    { landing: true, relay: true, socks_host: '127.0.0.1', landing_nodes: JSON.stringify([custom]) },
  );
  assert.equal(node(mixed, 'HomeExit')['dialer-proxy'], undefined);
  assert.equal(node(mixed, 'Socks5-落地')['dialer-proxy'], undefined);

  const relayGroups = mixed['proxy-groups'].filter((item) => item.type === 'relay');
  assert.deepEqual(relayGroups.find((item) => item.name === '链式代理').proxies, ['前置代理', '落地节点']);
  assert.deepEqual(
    relayGroups.filter((item) => item.name !== '链式代理').map((item) => item.proxies),
    [['前置代理', 'Socks5-落地'], ['前置代理', 'HomeExit']],
  );
  assert.equal(group(mixed, 'Google').proxies[0], '链式代理');
  assert.equal(group(mixed, 'AI').proxies.includes('链式代理'), true);

  const onlyCustom = convert({ proxies: [ss('美国 01')] }, { landing: true, relay: true, landing_nodes: [custom] });
  const onlyRelayNames = onlyCustom['proxy-groups'].filter((item) => item.type === 'relay').map((item) => item.name);
  assert.equal(onlyRelayNames.includes('链式代理'), true);
  assert.equal(onlyRelayNames.includes('链式-落地'), true);
  assert.equal(group(onlyCustom, 'Google').proxies[0], '链式代理');
});

test('只有订阅落地节点时也直接提供地区入口；关闭 dialer/relay 时不生成', () => {
  const proxies = [ss('香港 家宽 01'), ss('日本家宽'), ss('美国 01'), ss('美国 02'), ss('美国 03')];

  const config = convert({ proxies }, { landing: true, dialer: true });
  assert.deepEqual(group(config, '落地节点').proxies, ['香港 家宽 01', '日本家宽']);
  assert.equal(node(config, '香港 家宽 01')['dialer-proxy'], '前置代理');
  assert.equal(node(config, '日本家宽')['dialer-proxy'], '前置代理');
  assert.equal(group(config, '链式代理'), undefined);
  assert.equal(group(config, 'Google').proxies[0], '落地节点');
  assert.equal(group(config, '选择节点').proxies.includes('落地到日本'), true);

  const off = convert({ proxies }, { landing: true, dialer: false, relay: false });
  assert.equal(group(off, '链式代理'), undefined);
  assert.equal(group(off, '落地到香港'), undefined);
  assert.deepEqual(group(off, '落地节点').proxies, ['香港 家宽 01', '日本家宽']);
  assert.equal(node(off, '香港 家宽 01')['dialer-proxy'], undefined);
});

test('Stash 模式下自定义落地节点仍使用显式落地节点组并可正常转换字段', () => {
  const config = convert(
    { proxies: [ss('美国 01'), ss('香港 家宽 01')] },
    {
      landing: true,
      stash: true,
      socks_host: '127.0.0.1',
      landing_nodes: JSON.stringify([
        { name: 'MyH2', type: 'hysteria2', server: 'h2.example.com', port: 443, password: 'pw' },
      ]),
    },
  );

  assert.deepEqual(group(config, '落地节点').proxies, ['Socks5-落地', 'MyH2', '香港 家宽 01']);
  assert.equal(group(config, '落地节点')['include-all'], undefined);
  assert.equal(group(config, '链式代理'), undefined);
  assert.deepEqual(group(config, '落地到香港').proxies, ['香港 家宽 01']);
  assert.equal(group(config, 'Google').proxies[0], '落地节点');
  assert.equal(node(config, 'MyH2').auth, 'pw');
  assert.equal(node(config, 'MyH2').password, undefined);
  assert.equal(node(config, 'MyH2')['dialer-proxy'], '前置代理');
  assert.equal(node(config, '香港 家宽 01')['dialer-proxy'], '前置代理');
  assert.equal(config['proxy-groups'].some((item) => item['include-all'] || item.filter), false);
});
