'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('serves the replacement frontend and persists revision-checked drafts', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'proxy-rules-studio-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const child = spawn(process.execPath, [path.join(__dirname, '../workbench/server.js')], {
    env: { ...process.env, WORKBENCH_HOST: '127.0.0.1', WORKBENCH_PORT: '0', WORKBENCH_STATE_DIR: directory, WORKBENCH_AUTH_TOKEN: 'test-token' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (child.exitCode !== null) return;
    const closed = once(child, 'close');
    child.kill();
    await closed;
  });
  const [output] = await once(child.stdout, 'data');
  const base = String(output).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const request = (route, { method = 'GET', body, headers } = {}) => fetch(base + route, {
    method,
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal((await fetch(base + '/')).status, 401);
  assert.match(await (await request('/')).text(), /Proxy Rules Studio/);
  assert.equal((await request('/app.js')).status, 404);
  assert.equal((await request('/styles.css')).status, 404);
  const converterSource = await (await request('/api/convert.js')).text();
  assert.match(converterSource, /function main\(config\)/);
  for (const asset of ['convert.js', 'studio-storage.js', ...[2, 3, 4, 5, 6].map((n) => `studio-v${n}.js`)]) {
    assert.equal((await request('/' + asset)).status, 200);
  }

  const revision = null;
  const profile = { rules: [{ type: 'MATCH' }], groups: [], providers: [], countries: [], landing: [], dns: [], history: [], settings: {}, repo: {}, revision: 1 };
  const body = { revision, state: { current: '默认方案', profiles: { 默认方案: profile } } };
  assert.equal((await request('/api/studio', { method: 'PUT', body, headers: { Origin: 'https://example.com' } })).status, 403);
  const results = await Promise.all([request('/api/studio', { method: 'PUT', body }), request('/api/studio', { method: 'PUT', body })]);
  assert.deepEqual(results.map((res) => res.status).sort(), [200, 409]);
  const snapshot = await (await request('/api/studio')).json();
  const response = await request('/api/rules', {
    method: 'POST',
    body: { revision: snapshot.revision, profile: '默认方案', rule: { type: 'DOMAIN-SUFFIX', value: 'example.com', policy: 'DIRECT' } },
  });
  assert.equal(response.status, 201, await response.clone().text());
  const result = await response.json();
  assert.notEqual(result.revision, snapshot.revision);
  const list = await (await request('/api/rules')).json();
  assert.deepEqual(list.items.map(({ type }) => type), ['DOMAIN-SUFFIX', 'MATCH']);
  const persisted = await (await request('/api/studio')).json();
  assert.equal(persisted.state.profiles['默认方案'].audit[0].action, 'REST API 新增规则');
  assert.match(await (await request('/studio-storage.js')).text(), /example\.com/);

  const converted = await request('/api/compile', {
    method: 'POST',
    body: {
      config: { proxies: [
        { name: '美国 01', type: 'http', server: 'proxy.example', port: 443 },
        { name: '美国 01', type: 'http', server: 'proxy.example', port: 443 },
        { name: '美国 02', type: 'proxy', server: 'proxy-2.example', port: 443 },
        { name: '美国 03', type: 'proxy', server: 'proxy-3.example', port: 443 },
        { name: '日本 01', type: 'http', server: 'jp.example', port: 443 },
      ] },
      arguments: { full: true, landing: false },
    },
  });
  assert.equal(converted.status, 200, await converted.clone().text());
  const compiled = await converted.json();
  assert.equal(compiled.converter, 'convert.js');
  assert.equal(compiled.config['proxy-groups'].some((group) => group.name === '美国节点'), true);
  assert.equal(compiled.config['proxy-groups'].some((group) => group.name === 'GLOBAL'), true);
  assert.equal(compiled.config['mixed-port'], 7890);
  assert.equal(compiled.config['external-controller'], '127.0.0.1:9999');
  assert.equal(compiled.config.proxies.length, 4, '重复节点应按 convert.js 规则去重');
  assert.equal(typeof compiled.config.dns['enhanced-mode'], 'string');
  assert.equal(compiled.config.sniffer.enable, true);
  assert.equal(compiled.config['geox-url'].geosite.includes('geosite.dat'), true);

  const landed = await request('/api/compile', {
    method: 'POST',
    body: {
      config: { proxies: [{ name: '美国 01', type: 'http', server: 'proxy.example', port: 443 }] },
      arguments: { landing: true, dialer: true, socks_host: '127.0.0.1', socks_port: 1080, socks_name: '落地测试' },
    },
  });
  assert.equal(landed.status, 200, await landed.clone().text());
  const landedConfig = (await landed.json()).config;
  assert.equal(landedConfig.proxies.at(-1)['dialer-proxy'], '前置代理');
  assert.equal(landedConfig.proxies.at(-1).name, '落地测试');
  assert.equal(landedConfig['proxy-groups'].some((group) => group.name === '落地节点'), true);

  const relay = await request('/api/compile', {
    method: 'POST',
    body: {
      config: { proxies: [{ name: '美国 01', type: 'http', server: 'proxy.example', port: 443 }] },
      arguments: { landing: true, relay: true, socks_host: '127.0.0.1', socks_port: 1080 },
    },
  });
  const relayConfig = (await relay.json()).config;
  const relayNode = relayConfig.proxies.find((proxy) => proxy.name === 'Socks5-落地');
  assert.equal(relayNode['dialer-proxy'], undefined, 'relay 模式不得再叠加 dialer-proxy');
  assert.equal(relayConfig['proxy-groups'].find((group) => group.name === '链式-落地').type, 'relay');

  const stash = await request('/api/compile', {
    method: 'POST',
    body: {
      config: { proxies: [
        { name: 'H2', type: 'hysteria2', server: 'h2.example', port: 443, password: 'secret' },
        { name: 'VLESS', type: 'vless', server: 'v.example', port: 443, uuid: 'uuid', servername: 'sni.example', encryption: 'none', alterId: 0, cipher: 'auto' },
        { name: '日本家宽', type: 'ss', server: 'jp.example', port: 443, cipher: 'aes-128-gcm', password: 'secret' },
      ] },
      arguments: { stash: true, landing: true, full: true },
    },
  });
  assert.equal(stash.status, 200, await stash.clone().text());
  const stashConfig = (await stash.json()).config;
  assert.equal(stashConfig.proxies[0].auth, 'secret');
  assert.equal(stashConfig.proxies[0].password, undefined);
  assert.equal(stashConfig.proxies[1].sni, 'sni.example');
  assert.equal(stashConfig.proxies[1].servername, undefined);
  assert.equal(stashConfig['proxy-groups'].some((group) => group['include-all'] || group.filter), false);
  assert.equal(stashConfig['proxy-groups'].some((group) => group.name === 'GLOBAL'), false);
  assert.deepEqual(stashConfig.dns.nameserver, ['https://doh.sundays.ink/dns-query']);
  assert.deepEqual(stashConfig.dns.fallback, [
    'https://1.1.1.1/dns-query',
    'https://dns.google/dns-query',
  ]);
  assert.equal(stashConfig['rule-providers'].UserRules, undefined);
});
