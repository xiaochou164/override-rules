'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { convert, sourcePath } = require('./convert-runner');

const publicDir = path.join(__dirname, 'public');
const dataDir = path.resolve(process.env.WORKBENCH_STATE_DIR || path.join(__dirname, '.data'));
const dataFile = path.join(dataDir, 'studio.json');
const token = process.env.WORKBENCH_AUTH_TOKEN;
const oidcIssuer = (process.env.CASDOOR_ISSUER || '').replace(/\/$/, '');
const oidcClientId = process.env.CASDOOR_CLIENT_ID || '';
const oidcClientSecret = process.env.CASDOOR_CLIENT_SECRET || '';
const oidcRedirectUri = process.env.CASDOOR_REDIRECT_URI || '';
const oidcSessions = new Map();
const oidcStates = new Map();
const oidcEnabled = Boolean(oidcIssuer && oidcClientId && oidcClientSecret && oidcRedirectUri);
const host = process.env.WORKBENCH_HOST || '127.0.0.1';
const port = Number(process.env.WORKBENCH_PORT || 3088);
const maxBody = 5 * 1024 * 1024;
const assets = new Set(['index.html', 'convert.js', 'studio-storage.js', ...[2, 3, 4, 5, 6].map((n) => `studio-v${n}.js`)]);

function respond(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map(part => part.trim().split('=')));
}

function authorized(req) {
  if (oidcEnabled) {
    const session = oidcSessions.get(cookies(req).studio_session);
    if (session && session.expires > Date.now()) return true;
  }
  if (!token) return true;
  const header = req.headers.authorization || '';
  const candidate = header.startsWith('Bearer ') ? header.slice(7)
    : header.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64').toString().split(':').slice(1).join(':') : '';
  const a = Buffer.from(candidate);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function readSnapshot() {
  try { return JSON.parse(await fs.readFile(dataFile, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { revision: null, state: null };
    throw error;
  }
}

function validateDraft(state) {
  const isRecord = (value) => value && typeof value === 'object' && !Array.isArray(value);
  if (!isRecord(state) || !isRecord(state.profiles) || typeof state.current !== 'string'
    || !Object.hasOwn(state.profiles, state.current)) return false;
  const profiles = Object.entries(state.profiles);
  return profiles.length <= 100 && profiles.every(([name, profile]) =>
    name.length > 0 && name.length <= 160 && isRecord(profile)
    && ['rules', 'groups', 'providers', 'countries', 'landing', 'dns', 'history'].every((key) =>
      Array.isArray(profile[key]) && profile[key].every(isRecord))
    && isRecord(profile.settings) && isRecord(profile.repo));
}

let writeQueue = Promise.resolve();
function saveSnapshot(input, update = () => input.state) {
  const operation = writeQueue.then(async () => {
    const snapshot = await readSnapshot();
    if (snapshot.revision !== input.revision) return null;
    const next = { revision: crypto.randomUUID(), state: update(snapshot.state) };
    const temporary = path.join(dataDir, `.studio-${next.revision}.tmp`);
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, dataFile);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return next;
  });
  writeQueue = operation.catch(() => {});
  return operation;
}

async function parseJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= maxBody) chunks.push(chunk);
  }
  if (size > maxBody) return { error: '工作台草稿超过 5 MB', code: 413 };
  try { return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }; }
  catch { return { error: '无效的 JSON 请求', code: 400 }; }
}

const listResources = new Set(['rules', 'groups', 'providers', 'countries', 'dns', 'rulesets', 'landing', 'audit', 'history']);
const ruleTypes = new Set(['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'IP-CIDR', 'IP-CIDR6', 'GEOSITE', 'GEOIP', 'RULE-SET', 'DST-PORT', 'PROCESS-NAME']);
const builtin = ['DIRECT', 'REJECT'];

function createRule(state, { profile, rule }) {
  const draft = state?.profiles[profile];
  if (!draft || !Object.hasOwn(state.profiles, profile)) throw new Error('配置方案不存在');
  const { type, value, policy, enabled = true, comment = '', options = '' } = rule || {};
  if (!ruleTypes.has(type) || typeof value !== 'string' || !value.trim() || /[,\r\n]/.test(value)
    || typeof enabled !== 'boolean' || typeof comment !== 'string' || typeof options !== 'string'
    || ![...builtin, ...draft.groups.map((group) => group.name)].includes(policy)) throw new Error('规则字段不合法');
  if (type === 'RULE-SET' && !draft.providers.some((provider) => provider.name === value && provider.enabled)) {
    throw new Error('规则引用的 Provider 不存在');
  }
  const item = { id: crypto.randomUUID(), type, value: value.trim(), policy, enabled, comment, options, source: 'REST API' };
  const match = draft.rules.findIndex((row) => row.type === 'MATCH');
  draft.rules.splice(match < 0 ? draft.rules.length : match, 0, item);
  draft.audit ??= [];
  draft.audit.unshift({ id: crypto.randomUUID(), page: 'rules', action: 'REST API 新增规则', time: new Date().toISOString(), revision: draft.revision });
  draft.revision++;
  return item;
}

function allowWrite(req) {
  const origin = req.headers.origin;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  try { return !origin || new URL(origin).host === req.headers.host; }
  catch { return false; }
}

async function handleResource(req, res, url, resource) {
  if (req.method === 'GET') {
    const snapshot = await readSnapshot();
    const profile = url.searchParams.get('profile') || snapshot.state?.current;
    const profiles = snapshot.state?.profiles;
    if (!profiles || !Object.hasOwn(profiles, profile)) return respond(res, 404, { error: '配置方案不存在' });
    const draft = profiles[profile];
    const items = draft[resource] || [];
    return respond(res, 200, { items, total: items.length, revision: snapshot.revision });
  }
  if (req.method !== 'POST' || resource !== 'rules') return respond(res, 405, { error: '此资源不支持该方法' });
  if (!allowWrite(req)) return respond(res, 403, { error: '禁止跨站写入工作台' });
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return respond(res, 415, { error: '请求必须使用 application/json' });
  const input = await parseJson(req);
  if (input.error) return respond(res, input.code, { error: input.error });
  if (!input.value || typeof input.value !== 'object') return respond(res, 422, { error: '请求结构无效' });
  let item;
  let result;
  try {
    result = await saveSnapshot(input.value, (state) => {
      item = createRule(state, input.value);
      return state;
    });
  } catch (error) {
    if (error.code) throw error;
    return respond(res, 422, { error: error.message });
  }
  if (!result) return respond(res, 409, { error: '服务端草稿已更新。请先导出当前改动，再刷新页面' });
  return respond(res, 201, { item, revision: result.revision, state: result.state });
}

async function handleCompile(req, res) {
  if (req.method !== 'POST') return respond(res, 405, { error: '此端点仅支持 POST' });
  if (!allowWrite(req)) return respond(res, 403, { error: '禁止跨站调用转换服务' });
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    return respond(res, 415, { error: '请求必须使用 application/json' });
  }
  const input = await parseJson(req);
  if (input.error) return respond(res, input.code, { error: input.error });
  const value = input.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !value.config || typeof value.config !== 'object' || Array.isArray(value.config)) {
    return respond(res, 422, { error: '请求必须包含 config JSON 对象' });
  }
  try {
    const result = convert(value.config, value.arguments || {});
    return respond(res, 200, { config: result, converter: 'convert.js' });
  } catch (error) {
    return respond(res, 422, { error: error.message || '转换失败' });
  }
}

function redirect(res, location, cookie) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...(cookie ? { 'Set-Cookie': cookie } : {}) });
  res.end();
}

async function handleOidc(req, res, url) {
  if (!oidcEnabled) return respond(res, 404, { error: 'OIDC 未配置' });
  if (url.pathname === '/auth/login') {
    const state = crypto.randomBytes(24).toString('hex');
    oidcStates.set(state, Date.now() + 10 * 60 * 1000);
    const target = new URL(oidcIssuer + '/login/oauth/authorize');
    target.search = new URLSearchParams({ client_id: oidcClientId, response_type: 'code', redirect_uri: oidcRedirectUri, scope: 'openid profile email', state }).toString();
    return redirect(res, target.href, `studio_oidc_state=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600`);
  }
  if (url.pathname === '/auth/logout') {
    const sessionId = cookies(req).studio_session;
    oidcSessions.delete(sessionId);
    return redirect(res, '/', 'studio_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  }
  if (url.pathname === '/auth/callback') {
    const state = url.searchParams.get('state');
    if (!state || oidcStates.get(state) < Date.now() || cookies(req).studio_oidc_state !== state) return respond(res, 400, { error: 'OIDC state 无效或已过期' });
    oidcStates.delete(state);
    const code = url.searchParams.get('code');
    if (!code) return respond(res, 400, { error: 'Casdoor 未返回授权码' });
    const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: oidcClientId, client_secret: oidcClientSecret, code, redirect_uri: oidcRedirectUri });
    const tokenResponse = await fetch(oidcIssuer + '/api/login/oauth/access_token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    if (!tokenResponse.ok) return respond(res, 502, { error: 'Casdoor token 交换失败' });
    const access = await tokenResponse.json();
    const userResponse = await fetch(oidcIssuer + '/api/userinfo', { headers: { Authorization: `Bearer ${access.access_token}` } });
    if (!userResponse.ok) return respond(res, 502, { error: 'Casdoor 用户信息获取失败' });
    const sessionId = crypto.randomBytes(32).toString('hex');
    oidcSessions.set(sessionId, { user: await userResponse.json(), expires: Date.now() + 8 * 60 * 60 * 1000 });
    return redirect(res, '/', 'studio_session=' + sessionId + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800');
  }
  return null;
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (oidcEnabled && url.pathname.startsWith('/auth/')) return handleOidc(req, res, url);
  if (oidcEnabled && !authorized(req) && req.method === 'GET' && !url.pathname.startsWith('/api/')) return redirect(res, '/auth/login');
  if (!authorized(req)) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Proxy Rules Studio", charset="UTF-8"');
    return respond(res, 401, { error: '请输入工作台访问令牌作为密码' });
  }
  if (url.pathname === '/api/compile') return handleCompile(req, res);
  if (url.pathname === '/api/convert.js' && req.method === 'GET') {
    return respond(res, 200, await fs.readFile(sourcePath, 'utf8'), 'text/javascript; charset=utf-8');
  }

  if (url.pathname === '/api/studio') {
    if (req.method === 'GET') return respond(res, 200, await readSnapshot());
    if (req.method !== 'PUT') return respond(res, 405, { error: '此端点支持 GET 和 PUT' });
    if (!allowWrite(req)) return respond(res, 403, { error: '禁止跨站写入工作台' });
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
      return respond(res, 415, { error: '请求必须使用 application/json' });
    }
    const input = await parseJson(req);
    if (input.error) return respond(res, input.code, { error: input.error });
    if (!validateDraft(input.value?.state)) return respond(res, 422, { error: '工作台草稿结构无效' });
    const result = await saveSnapshot(input.value);
    if (!result) return respond(res, 409, { error: '服务端草稿已更新。请先导出当前改动，再刷新页面' });
    return respond(res, 200, { revision: result.revision });
  }

  const resource = url.pathname.slice('/api/'.length);
  if (url.pathname.startsWith('/api/') && listResources.has(resource)) return handleResource(req, res, url, resource);

  const asset = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  if (req.method !== 'GET' || !assets.has(asset)) return respond(res, 404, { error: '页面或接口不存在' });
  let content = asset === 'convert.js'
    ? await fs.readFile(sourcePath, 'utf8')
    : await fs.readFile(path.join(publicDir, asset), 'utf8');
  if (asset === 'studio-storage.js') {
    const initial = JSON.stringify(await readSnapshot()).replaceAll('<', '\\u003c');
    content = content.replace('/* STUDIO_INITIAL_STATE */ { revision: null, state: null }', () => initial);
  }
  respond(res, 200, content, asset === 'index.html' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8');
}

if (!token && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
  throw new Error('绑定外部地址时须配置 WORKBENCH_AUTH_TOKEN');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error(error);
    if (!res.headersSent) respond(res, 500, { error: '工作台服务暂不可用' });
    else res.destroy();
  });
});
server.listen(port, host, () => {
  console.log(`Proxy Rules Studio listening on http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}/`);
});
