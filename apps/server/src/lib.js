import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { db, q, rows, row, count, json, parseJson, jsonText, transaction, aq, arows, arow, aone, acount, atransaction, amap, dialect, isMysql, SQL_MAX, SQL_MIN } from '../../../packages/database/src/store.js';
import { AUTH_PEPPER, CORS_ALLOWED_ORIGINS } from './config.js';
import { effectiveCapabilities, modalityChannel, normalizeAspectRatio, inputModeShortLabel, normalizeInputModeValue, normalizeAudioRole, audioRoleShortLabel, requiresFirstFrameFor, MUSIC_MODES, AUTO_TEXT_OMNI_MODE } from './services/modelCapabilities.js';
import { previewKindFor, previewModeFor, canRenderNatively, signPreviewTicket } from './services/materialPreview.js';
import { cacheAuthUser, cacheAuthOrg, getCachedAuthUser, getCachedAuthOrg, invalidateAuthUser } from './services/authCache.js';

const TOKEN_TTL_DAYS = 7;
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true' || process.env.DEPLOYMENT_MODE === 'internal-test' || process.env.NODE_ENV === 'production';
const PEPPER = AUTH_PEPPER;

export const PLATFORM_ADMIN_PERMISSIONS = Object.freeze([
  'ADMIN_ORGANIZATIONS',
  'ADMIN_COURSES',
  'ADMIN_WORKS',
  'ADMIN_BILLING',
  'ADMIN_CONTENT',
  'ADMIN_ANALYTICS',
  'ADMIN_AUDIT',
]);
const PLATFORM_ADMIN_PERMISSION_SET = new Set(PLATFORM_ADMIN_PERMISSIONS);
// 未登记的 /api/admin/* 用这个标记：默认拒绝，避免新增端点静默落到某个业务域
export const UNREGISTERED_PLATFORM_PERMISSION = 'ADMIN_UNREGISTERED';

export function isRootPlatformAdmin(auth) {
  return auth?.user?.role === 'SUPER_ADMIN'
    && (auth.user.login === 'root'
      || auth.user.permissions?.includes('*')
      || PLATFORM_ADMIN_PERMISSIONS.every((permission) => auth.user.permissions?.includes(permission)));
}

export function requirePlatformPermission(ctx, permission) {
  const auth = requireRole(ctx, ['SUPER_ADMIN']);
  if (permission === UNREGISTERED_PLATFORM_PERMISSION) {
    if (isRootPlatformAdmin(auth)) return auth;
    throw errors.forbidden('该平台端点尚未登记权限域，默认拒绝访问', 'PLATFORM_ENDPOINT_UNREGISTERED');
  }
  // 自助类端点（如改自己的密码）不挂业务域权限，登录即可
  if (permission === 'ADMIN_SELF') return auth;
  if (!PLATFORM_ADMIN_PERMISSION_SET.has(permission)) throw new Error(`Unknown platform permission: ${permission}`);
  if (!isRootPlatformAdmin(auth) && !(auth.user.permissions || []).includes(permission)) {
    throw errors.forbidden('当前账号没有该业务域权限', 'PERMISSION_DENIED', { permission });
  }
  return auth;
}

export function platformPermissionForPathname(pathname) {
  const value = String(pathname || '');
  if (!value.startsWith('/api/admin/')) return null;
  const routes = [
    ['/api/admin/audit-logs', 'ADMIN_AUDIT'],
    ['/api/admin/platform-admins', 'ADMIN_AUDIT'],
    ['/api/admin/client-update', 'ADMIN_AUDIT'],
    ['/api/admin/client-feedback', 'ADMIN_CONTENT'],
    ['/api/admin/dashboard', 'ADMIN_ANALYTICS'],
    ['/api/admin/overview', 'ADMIN_ANALYTICS'],
    ['/api/admin/ai-usage', 'ADMIN_ANALYTICS'],
    ['/api/admin/organizations', 'ADMIN_ORGANIZATIONS'],
    ['/api/admin/platform-users', 'ADMIN_ORGANIZATIONS'],
    ['/api/admin/course-series', 'ADMIN_COURSES'],
    ['/api/admin/course-lessons', 'ADMIN_COURSES'],
    ['/api/admin/course-marketplace', 'ADMIN_COURSES'],
    // AI答题题库（2026-11）：与课包/课程编排同一业务域，平台端上传、所有学生可见。
    ['/api/admin/quizzes', 'ADMIN_COURSES'],
    ['/api/admin/works', 'ADMIN_WORKS'],
    ['/api/admin/vibecoding-works', 'ADMIN_WORKS'],
    ['/api/admin/work-reports', 'ADMIN_WORKS'],
    ['/api/admin/work-data', 'ADMIN_WORKS'],
    ['/api/admin/billing', 'ADMIN_BILLING'],
    ['/api/admin/billing-config', 'ADMIN_BILLING'],
    // VibeCoding 全局提示词（2026-11-01）：与 AI 渠道/模型同一块配置能力，
    // 后台放在「AI 能力与价格」页里改，所以挂 ADMIN_BILLING。
    ['/api/admin/vibecoding-prompt', 'ADMIN_BILLING'],
    // 作品调用模型（2026-11-03）：与 AI 渠道/模型同一块配置能力，后台在「AI 能力与价格」页里改。
    ['/api/admin/works-llm', 'ADMIN_BILLING'],
    ['/api/admin/compute-attempts', 'ADMIN_BILLING'],
    ['/api/admin/compute-gateway', 'ADMIN_BILLING'],
    ['/api/admin/compute-pricing', 'ADMIN_BILLING'],
    ['/api/admin/compute-pools', 'ADMIN_BILLING'],
    ['/api/admin/financial-reporting', 'ADMIN_BILLING'],
    ['/api/admin/authorizations', 'ADMIN_BILLING'],
    ['/api/admin/license-purchases', 'ADMIN_BILLING'],
    ['/api/admin/license-reports', 'ADMIN_BILLING'],
    ['/api/admin/file-assets', 'ADMIN_CONTENT'],
    ['/api/admin/website-content', 'ADMIN_CONTENT'],
    // 通知 / 物料 / 线索：此前靠兜底落到 ADMIN_CONTENT，这里显式登记
    ['/api/admin/inbox', 'ADMIN_CONTENT'],
    ['/api/admin/materials', 'ADMIN_CONTENT'],
    ['/api/admin/notification-templates', 'ADMIN_CONTENT'],
    ['/api/admin/notification-events', 'ADMIN_CONTENT'],
    ['/api/admin/notification-failures', 'ADMIN_CONTENT'],
    ['/api/admin/notification-queue', 'ADMIN_CONTENT'],
    ['/api/admin/leads', 'ADMIN_ORGANIZATIONS'],
    // 自助操作（改自己的密码等）：只要登录了平台管理员就能用，不挂业务域权限
    ['/api/admin/me', 'ADMIN_SELF'],
  ];
  return routes.find(([prefix]) => value === prefix || value.startsWith(prefix + '/'))?.[1] || UNREGISTERED_PLATFORM_PERMISSION;
}

export function id(prefix) {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
}

// 学生个人主页的 token（2026-09-27）。形状照 `wst_`（作品）/ `vbt_`（VibeCoding 提交）那两套来，
// 前缀换成 `ust_`（user share token）。
export function newHomeToken() {
  return `ust_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
}

/** 摇一个当前没被占用的主页 token（先查一次只是省一次异常；真撞了由唯一索引兜底）。 */
export async function generateHomeToken() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const token = newHomeToken();
    if (!await arow('SELECT id FROM users WHERE home_token=?', [token])) return token;
  }
  throw new Error('生成个人主页链接失败：连着 5 次都撞上了已占用的 token');
}

/**
 * 取学生的个人主页 token，没有就现在生成一个（幂等）。
 *
 * ⚠️ 为什么要"没有就生成"这一层：这个功能上线前建的存量学生（导入的、更早机构端建的）
 * 全都 `home_token IS NULL`，只在建号路径里生成的话他们永远没有主页链接。
 * 见到就补 = 他们第一次访问自己的主页相关页面时自动补上，不需要一次性脚本兜底
 * （一次性回填脚本仍然值得跑，见 deploy/production/migrate/20-backfill-home-tokens.mjs
 * —— 目的是让链接**稳定**，而不是"访问过一次才生成"）。
 *
 * 只传 userId：调用方手里往往只有 session 里的 id，不必先把整行读出来。
 */
export async function ensureHomeToken(userId) {
  const key = String(userId || '');
  if (!key) return null;
  const current = await arow('SELECT id, home_token FROM users WHERE id=?', [key]);
  if (!current) return null;
  if (current.home_token) return current.home_token;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const token = newHomeToken();
    try {
      if (await arow('SELECT id FROM users WHERE home_token=?', [token])) continue;
      await aq('UPDATE users SET home_token=?, updated_at=? WHERE id=?', [token, nowIso(), key]);
      invalidateAuthUser(key);
      return token;
    } catch (error) {
      // 并发下两个请求可能同时摇到同一个（极小概率）—— 被唯一索引拒了就重摇，别把 500 抛给学生。
      if (attempt === 4) throw error;
    }
  }
  throw new Error('生成个人主页链接失败：连着 5 次都撞上了已占用的 token');
}

export function nowIso() {
  return new Date().toISOString();
}

/**
 * 头像图的**公开地址**：`users.avatar_asset_id` → 公开读口（`/api/public/file-assets/<id>/download`）。
 * 没有图就返回 null（调用方自己退回预设头像 / "首字圆形"）。
 * 那口子只放行 `visibility IN ('PUBLIC_PLATFORM','PUBLIC_RELEASE')` 的文件，而且拒绝教学素材 ——
 * 所以学生上传头像时必须用 `PUBLIC_PLATFORM`，否则公开主页上会是一张 403 的破图。
 */
export function avatarUrlOf(assetId) {
  const id = String(assetId || '').trim();
  return id ? `/api/public/file-assets/${encodeURIComponent(id)}/download` : null;
}

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(`${PEPPER}:${String(password)}`, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [scheme, salt, storedHash] = String(stored || '').split(':');
  if (scheme !== 'scrypt' || !salt || !storedHash) return false;
  const actual = scryptSync(`${PEPPER}:${String(password)}`, salt, 64);
  const expected = Buffer.from(storedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function tokenHash(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message || code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toResponse() {
    const error = { code: this.code, message: this.message };
    if (this.details !== undefined) error.details = this.details;
    return { success: false, ok: false, error };
  }
}

export const errors = {
  unauthorized: (message = '登录状态无效', code = 'SESSION_INVALID', details) => new ApiError(401, code, message, details),
  tooMany: (message = '请求过于频繁，请稍后再试', code = 'RATE_LIMITED', details) => new ApiError(429, code, message, details),
  forbidden: (message = '无权访问', code = 'FORBIDDEN', details) => new ApiError(403, code, message, details),
  notFound: (message = '资源不存在', code = 'NOT_FOUND', details) => new ApiError(404, code, message, details),
  badRequest: (message = '请求参数错误', code = 'VALIDATION_ERROR', details) => new ApiError(400, code, message, details),
  conflict: (message = '资源状态冲突', code = 'CONFLICT', details) => new ApiError(409, code, message, details),
  serviceUnavailable: (message = '服务暂不可用', code = 'SERVICE_UNAVAILABLE', details) => new ApiError(503, code, message, details),
};

export function envelope(data) {
  return { success: true, ok: true, data: data ?? null };
}

export function requestContext(req) {
  const url = new URL(req.url || '/', 'http://local');
  return {
    pathname: url.pathname.replace(/\/+$/, '') || '/',
    search: url.searchParams,
    method: String(req.method || 'GET').toUpperCase(),
  };
}

function parseLimit(limit) {
  if (Number.isFinite(limit)) return Number(limit);
  const match = String(limit || '1mb').trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb)?$/);
  if (!match) return 1024 * 1024;
  const multiplier = { b: 1, kb: 1024, mb: 1024 * 1024 }[match[2] || 'b'];
  return Math.floor(Number(match[1]) * multiplier);
}

export async function readBodyBuffer(req, limit = '1mb') {
  const maxBytes = parseLimit(limit);
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += value.length;
    if (total > maxBytes) throw errors.badRequest('请求体过大', 'PAYLOAD_TOO_LARGE');
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
export async function readJson(req, limit = '1mb') {
  const maxBytes = parseLimit(limit);
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += value.length;
    if (total > maxBytes) throw errors.badRequest('请求体过大', 'PAYLOAD_TOO_LARGE');
    chunks.push(value);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    const result = JSON.parse(text);
    if (result === null || Array.isArray(result) || typeof result !== 'object') {
      throw errors.badRequest('请求体必须为 JSON 对象', 'INVALID_JSON');
    }
    return result;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw errors.badRequest('JSON 格式错误', 'INVALID_JSON');
  }
}

function isAllowedOrigin(origin) {
  return !origin || CORS_ALLOWED_ORIGINS.includes(origin);
}

export function securityHeaders(extra = {}) {
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    ...extra,
  };
}

/**
 * LIKE 的**转义子句**：两种方言写法不同，这是"SQLite 容忍、MySQL 严格"的又一例。
 *
 *   · SQLite 的字符串里反斜杠不是转义符 → 写 `ESCAPE '\'` 就是"用反斜杠转义"（一个字符）✓
 *   · MySQL 默认把反斜杠当转义符 → `'\'` 会被读成**没结束的字符串**，整条 SQL 直接
 *     `ER_PARSE_ERROR`（2026-09-26 生产实测：平台端/机构端/学生端**只要带关键字搜索就 500**，
 *     而本地 SQLite 套件一路绿 —— 曲线来自 p13 那条"间歇飘"，根因就是它）。
 *     要在 MySQL 里表达同一个意思得写成 `ESCAPE '\\'`（SQL 文本里两个反斜杠）。
 *
 * 所以**别在 SQL 里手写 ESCAPE**：一律用这个函数 + likeKeyword()。
 */
export function likeEscapeClause() {
  // ⚠️ 两个分支的**反斜杠个数不一样**，别"顺手统一"：
  //   MySQL 分支的 JS 字面量是 "…ESCAPE '\\\\'" → 落到 SQL 文本是 ESCAPE '\\'（两个反斜杠 = 一个字符）
  //   SQLite 分支的 JS 字面量是 "…ESCAPE '\\'"   → 落到 SQL 文本是 ESCAPE '\'（一个反斜杠）
  return isMysql ? "ESCAPE '\\\\'" : "ESCAPE '\\'";
}

/** LIKE 的**关键字**（把用户输入里的 % _ \ 转义掉，再用 % 包起来）—— 配套 likeEscapeClause()。 */
export function likeKeyword(search) {
  return `%${String(search == null ? '' : search).replace(/[%_\\]/g, (char) => `\\${char}`)}%`;
}

export function corsHeaders(req, extra = {}) {
  const origin = String(req?.headers?.origin || '').trim();
  const headers = {
    ...securityHeaders(),
    'access-control-allow-headers': 'content-type,authorization,x-requested-with',
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'access-control-max-age': '600',
    vary: 'Origin',
    ...extra,
  };
  if (isAllowedOrigin(origin)) {
    if (origin) headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-credentials'] = 'true';
  }
  return headers;
}

export function sendJson(res, status, payload, req, extraHeaders = {}) {
  const text = JSON.stringify(payload);
  const internalHeaders = process.env.DEPLOYMENT_MODE === 'internal-test'
    ? { 'x-robots-tag': 'noindex, nofollow, noarchive', 'x-internal-test': 'true' }
    : {};
  res.writeHead(status, corsHeaders(req, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    // ⭐ 2026-10-14（客户端报「运行时密钥已过期」，它们第 1 条要的就是这个）：**API 的 JSON 响应一律不许被缓存**。
    //    以前这里一个 `cache-control` 都没有 —— `client-context` 每次都现签一把运行时密钥（见 runtimeGateway），
    //    响应却没有缓存指示：中间代理/客户端自己的 HTTP 缓存都可能按启发式把旧响应留下，
    //    下一次就是"拿着一把早过期的密钥去调网关"。要缓存的调用方用 `extraHeaders` 覆盖（它在后面展开）。
    'cache-control': 'no-store',
    ...internalHeaders,
    ...extraHeaders,
  }));
  res.end(text);
}

export function sendNoContent(res, req, extraHeaders = {}) {
  const internalHeaders = process.env.DEPLOYMENT_MODE === 'internal-test'
    ? { 'x-robots-tag': 'noindex, nofollow, noarchive', 'x-internal-test': 'true' }
    : {};
  res.writeHead(204, corsHeaders(req, { ...internalHeaders, ...extraHeaders }));
  res.end();
}

// ── 会话 cookie 的分端隔离（2026-09-25）──────────────────────────────────────────────
// 为什么要有"三个名字"：三个前端在生产上同源（aicyld.com 的 /、/admin/、/org/），而 cookie 是
// **浏览器级、只有一个名字**——谁最后登录谁把它顶掉。学生画布里的画面是 `<img>` 子资源请求，
// 只能靠 cookie 认证（带不了 Authorization），于是"后台/机构端登一次，学生画布上所有素材 403"：
// 2026-09-25 生产实测，9 张图 9 个 403，响应体正是 `requireRole(['STUDENT'])` 那条
// 「当前角色无权访问此资源」。localStorage 早就按端分桶了（见 packages/shared/src/auth.js），
// cookie 这次跟上：**每端自己的名字 + 自己的路径**，互相顶不掉。
//   · 学生端/官网：`platform_token`、`Path=/` —— 沿用老名字，学生浏览器里的 cookie 一个字节不用变；
//   · 机构端：`platform_token_org`、`Path=/api/org`（子资源都在 `/api/org/**` 下）；
//   · 平台端：`platform_token_admin`、`Path=/api/admin`。
// 读的时候按**请求路径**挑这一端的名字，找不到再退回老名字（老浏览器里 `Path=/` 的旧 cookie 还在，
// 不能一刀切断；超管用它看学生素材也照旧放行 —— 那是 authorizeFileAccess 的事）。
const LEGACY_COOKIE_NAME = 'platform_token';
const SCOPED_COOKIE_NAMES = { admin: 'platform_token_admin', org: 'platform_token_org' };
export const SCOPED_COOKIE_PATHS = { admin: '/api/admin', org: '/api/org' };

/** 这条路该认哪个 cookie 名（学生端/官网 = 老名字） */
function authCookieNameForPath(pathname) {
  const path = String(pathname || '');
  for (const [clientType, prefix] of Object.entries(SCOPED_COOKIE_PATHS)) {
    if (path === prefix || path.startsWith(prefix + '/')) return SCOPED_COOKIE_NAMES[clientType];
  }
  return LEGACY_COOKIE_NAME;
}

function readCookieValue(req, name) {
  const part = String(req.headers?.cookie || '')
    .split(/;\s*/)
    .find((item) => item.startsWith(name + '='));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : null;
}

function readToken(req, pathname = '') {
  const authorization = String(req.headers?.authorization || '').trim();
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (bearer) return bearer;
  // 这一端的名字 → 老名字 → 另一端（兼容：同一个浏览器里跨端看东西，例如超管看学生素材）
  return readCookieValue(req, authCookieNameForPath(pathname))
    || readCookieValue(req, LEGACY_COOKIE_NAME)
    || readCookieValue(req, SCOPED_COOKIE_NAMES.admin)
    || readCookieValue(req, SCOPED_COOKIE_NAMES.org);
}

export function assertUserAccountAvailable(user, org = null) {
  if (!user || user.deleted_at) throw errors.unauthorized('账号不存在或已删除', 'SESSION_INVALID');
  if (user.status !== 'ACTIVE') throw errors.unauthorized('账号已停用', 'ACCOUNT_DISABLED');
  if (user.expires_at && user.expires_at <= nowIso()) throw errors.unauthorized('账号已过期', 'ACCOUNT_EXPIRED');
  if (user.must_bind_phone && !user.phone_verified_at) throw errors.unauthorized('请先绑定手机号', 'PHONE_NOT_BOUND');
  if (!org) return;
  if (org.status === 'FROZEN') throw errors.unauthorized('机构当前已冻结', 'ORG_FROZEN');
  if (org.status === 'DISABLED') throw errors.unauthorized('机构当前已停用', 'ORG_DISABLED');
  if (org.status === 'EXPIRED' || (org.contract_expires_at && org.contract_expires_at <= nowIso())) {
    throw errors.unauthorized('机构合同已到期', 'ORG_CONTRACT_EXPIRED');
  }
}

export async function resolveAuth(req, pathname = '') {
  const token = readToken(req, pathname);
  if (!token) return { auth: null, error: null };
  const session = await arow('SELECT * FROM sessions WHERE token_hash = ?', [tokenHash(token)]);
  if (!session) {
    return { auth: null, error: errors.unauthorized('登录状态无效', 'SESSION_INVALID') };
  }
  if (session.superseded_at) {
    return { auth: null, error: errors.unauthorized('当前账号已在其他设备登录', 'SESSION_SUPERSEDED') };
  }
  if (session.expires_at <= nowIso()) {
    return { auth: null, error: errors.unauthorized('登录状态已过期', 'AUTH_EXPIRED') };
  }
  // 2026-11-12：users / organizations 走 5 秒短缓存（sessions 仍然每请求实时查 ——
  // 登出、撤销、改密/改角色踢下线必须立刻生效）。命中缓存也要重跑下面的断言：
  // expires_at / 合同到期这类判断依赖"当前时间"，不能缓存结果。
  let user = getCachedAuthUser(session.user_id);
  if (!user) {
    user = await arow('SELECT * FROM users WHERE id = ?', [session.user_id]);
    if (user) cacheAuthUser(user);
  }
  let org = null;
  if (user?.org_id) {
    org = getCachedAuthOrg(user.org_id);
    if (!org) {
      org = await arow('SELECT * FROM organizations WHERE id = ?', [user.org_id]);
      if (org) cacheAuthOrg(org);
    }
  }
  try {
    assertUserAccountAvailable(user, org);
  } catch (error) {
    return { auth: null, error };
  }
  return { auth: { token, session, user: normalizeUser(user, { includeAuthMeta: true }), rawUser: user, org }, error: null };
}

export async function getAuth(req, pathname = '') {
  return (await resolveAuth(req, pathname)).auth;
}

export function requireAuth(ctx) {
  if (ctx.auth) return ctx.auth;
  throw ctx.authError || errors.unauthorized();
}

export function requireRole(ctx, roles) {
  const auth = requireAuth(ctx);
  if (!roles.includes(auth.user.role)) throw errors.forbidden('当前角色无权访问该资源');
  return auth;
}

/**
 * 解析可选的 ISO 时间字段（expiresAt 那类）。返回 null = 没给/清空。
 *
 * ⚠️ 顺序必须是「先判无效、再 toISOString()」：反过来的话 `new Date('abc').toISOString()` 会抛
 *    `RangeError: Invalid time value`，被全局兜底变成 **500**，精心写的那条 400 分支永远走不到
 *    （2026-09-26 全站审计发现：fileAssets 里 6 处同款写法都是这样）。
 */
export function parseOptionalIsoDate(value, { label = 'expiresAt', code = 'INVALID_EXPIRES_AT' } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) throw errors.badRequest(`${label} 无效`, code);
  return time.toISOString();
}

// ⚠️ 2026-09-26 全站审计：这里原有的 `asBoolean()` 与上面的 `requirePermission()` **全仓零引用**，
//    已删除（留着会让新代码误以为"已经有人做布尔归一化/权限判据"）。需要时再写回来。

export function asPositiveInteger(value, field, { min = 1, max = Number.MAX_SAFE_INTEGER, fallback = undefined } = {}) {
  if ((value === undefined || value === null || value === '') && fallback !== undefined) return fallback;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < min || numeric > max) {
    throw errors.badRequest(`${field} 必须是 ${min} 到 ${max} 之间的整数`, 'VALIDATION_ERROR', { field });
  }
  return numeric;
}

// 列表分页参数：page/limit 从查询串解析，limit 始终有上限，避免无界查询
export function pageParams(search, { defaultLimit = 50, maxLimit = 200 } = {}) {
  const page = asPositiveInteger(search?.get?.('page'), '页码', { min: 1, max: 100000, fallback: 1 });
  const limit = asPositiveInteger(search?.get?.('limit'), '每页数量', { min: 1, max: maxLimit, fallback: defaultLimit });
  return { page, limit, offset: (page - 1) * limit };
}

// 统一分页响应：total 是筛选后的总条数，不是本页条数
export function pageResult(items, { page, limit, total }) {
  const safeTotal = Math.max(0, Number(total) || 0);
  return { items, total: safeTotal, page, limit, totalPages: Math.max(1, Math.ceil(safeTotal / limit)) };
}

export function nonEmptyString(value, field, { max = 500, fallback = undefined } = {}) {
  if ((value === undefined || value === null) && fallback !== undefined) return fallback;
  const text = String(value ?? '').trim();
  if (!text) throw errors.badRequest(`${field} 不能为空`, 'VALIDATION_ERROR', { field });
  if (text.length > max) throw errors.badRequest(`${field} 不能超过 ${max} 个字符`, 'VALIDATION_ERROR', { field });
  return text;
}

export function normalizeUser(value, { includeAuthMeta = false } = {}) {
  if (!value) return null;
  const storedPermissions = parseJson(value.permissions, []);
  const permissions = value.role === 'SUPER_ADMIN' && value.login === 'root' && storedPermissions.length === 0
    ? [...PLATFORM_ADMIN_PERMISSIONS]
    : storedPermissions;
  const result = {
    id: value.id,
    orgId: value.org_id || null,
    login: value.login,
    displayName: value.display_name,
    role: value.role,
    permissions,
    phone: value.phone || null,
    phoneVerifiedAt: value.phone_verified_at || null,
    mustBindPhone: !!value.must_bind_phone,
    status: value.status,
    expiresAt: value.expires_at || null,
    studentUsageScope: value.student_usage_scope || null,
    billingPackageId: value.billing_package_id || null,
    // 2026-09-13（P4 删积分）：月度额度 / 魔法石 / 个人积分 / 成员 AI 上限都不再对外返回。
    // 库里那几列保留给历史数据（删代码不删表的惯例），代码不再读写。
    avatarKey: value.avatar_key || null,
    // 学生自己上传的头像图（file_assets 的 id，见 schema.js 的 avatar_asset_id 注释）。
    // 展示地址不放在 normalizeUser 里 —— 那是**路由形状**的知识，由需要它的接口自己拼（avatarUrlOf）。
    avatarAssetId: value.avatar_asset_id || null,
    // 学生个人主页的专属 token（2026-09-27）：公开地址是 `/u/<token>`。
    // ⚠️ 它是**公开 token**（和 works.share_token 一个性质），不是秘密 —— 泄漏不等于泄漏数据，
    //    能看到什么由服务端那条公开接口按"已公开的作品"过滤。NULL = 还没生成（见 ensureHomeToken）。
    homeToken: value.home_token || null,
    guardian: value.guardian_name == null && value.guardian_phone == null && value.guardian_relationship == null ? null : {
      name: value.guardian_name || null,
      phone: value.guardian_phone || null,
      relationship: value.guardian_relationship || null,
      consentedAt: value.guardian_consented_at || null,
    },
    privacy: {
      showcaseAnonymous: !!value.privacy_showcase_anonymous,
      allowFeature: !!value.privacy_allow_feature,
    },
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  };
  if (includeAuthMeta) result.authenticated = true;
  return result;
}

export async function normalizeOrg(value) {
  if (!value) return null;
  const teacherSeats = Number(value.base_teacher_seats || 0) + Number(value.purchased_teacher_seats || 0);
  return {
    id: value.id,
    name: value.name,
    // P03（2026-09-18 按线框图）：机构简称 / 机构编码（ORG0001 这种，创建时生成、此后不变）/ 所属区域。
    shortName: value.short_name || null,
    orgCode: value.org_code || null,
    region: value.region || null,
    status: value.status,
    contractStartAt: value.contract_start_at,
    contractExpiresAt: value.contract_expires_at,
    isTrial: !!value.is_trial,
    baseTeacherSeats: Number(value.base_teacher_seats || 0),
    purchasedTeacherSeats: Number(value.purchased_teacher_seats || 0),
    teacherSeats,
    studentSeats: Number(value.student_seats || 0),
    studentUsedSeats: await acount("SELECT COUNT(*) AS n FROM users WHERE org_id=? AND role='STUDENT' AND deleted_at IS NULL", [value.id]),
    teacherUsedSeats: await acount("SELECT COUNT(*) AS n FROM users WHERE org_id = ? AND role = 'TEACHER' AND deleted_at IS NULL", [value.id]),
    contact: parseJson(value.contact, {}),
    createdBy: value.created_by || null,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  };
}

export function normalizePackage(value) {
  if (!value) return null;
  return {
    id: value.id,
    orgId: value.org_id,
    name: value.name,
    priceFen: Number(value.price_fen || 0),
    // 2026-09-13（P4 删积分）：monthlyCredits / bonusCredits 不再对外返回（列保留，代码不读写）
    durationDays: Number(value.duration_days || 0),
    capabilities: {
      allowImage: !!value.allow_image,
      allowMusic: !!value.allow_music,
      allowVideo: !!value.allow_video,
      allowPodcast: !!value.allow_podcast,
      allowDubbing: !!value.allow_dubbing,
    },
    studentSeats: Number(value.student_seats || 0),
    status: value.status,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  };
}

// 课包授权的有效条件：状态为 ACTIVE 且未过期（expires_at 为空表示永久有效）。
// 用 SQLite 的 ISO 时间戳与 nowIso() 同格式比较，避免各调用点手工拼参数。
// SQL 里的"现在"（用在准入条件的 `expires_at > NOW_SQL` 这类比较里）。
// ⚠️ **两种驱动必须产出完全相同的字符串形式**：`YYYY-MM-DDTHH:MM:SS.mmmZ`（24 字符、3 位毫秒）。
//    因为库里存的是 JS `toISOString()` 写的 ISO 串，而比较是按**字符串**比的 ——
//    格式差一位（比如 MySQL 的 %f 给 6 位）就会让"没过期"被判成"已过期"。
//    MySQL 没有 strftime，用 DATE_FORMAT + 微秒截断补到 3 位（已实测与 toISOString 同形同长）。
export const NOW_SQL = isMysql
  ? "CONCAT(DATE_FORMAT(NOW(3), '%Y-%m-%dT%H:%i:%s.'), LPAD(FLOOR(MICROSECOND(NOW(3))/1000), 3, '0'), 'Z')"
  : "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
export function assignmentActiveSql(alias = 'assignment') {
  return `(${alias}.status='ACTIVE' AND (${alias}.expires_at IS NULL OR ${alias}.expires_at > ${NOW_SQL}))`;
}
export function assignmentIsActive(value) {
  if (!value || value.status !== 'ACTIVE') return false;
  if (!value.expires_at) return true;
  return new Date(value.expires_at).getTime() > Date.now();
}

/**
 * 「机构能不能看到/使用这个课包」的唯一定义（平台口径，见交接说明第四节）。
 *
 * 平台课包**发布 ≠ 授权**：发布只是上架官网课程广场给人看，机构后台一律看不到，
 * 必须有该机构名下 ACTIVE 且未过期的授权（course_assignments）才行。
 * 机构自有课包只对本机构可见。
 *
 * 用法：调用方 FROM 里须 LEFT JOIN course_assignments（`assignmentActiveSql()` 做条件），
 * 本片段里的 `?` 就是**当前机构 id**（与既有 SQL 的参数顺序保持一致，不要挪位）。
 */
export function orgSeriesAccessSql(seriesAlias = 'series', assignmentAlias = 'assignment') {
  return `((${seriesAlias}.owner_type='PLATFORM' AND ${assignmentAlias}.id IS NOT NULL)`
    + ` OR (${seriesAlias}.owner_type='ORG' AND ${seriesAlias}.org_id = ?))`;
}

/**
 * 「这条作品还挂在一门**进行中**（待上课 / 上课中）的课堂里」的 SQL 判据（2026-09-26 用户口径）。
 *
 * 口径：**课堂还在进行中的作品，先不进平台后台**（平台端作品库、工作台的「提交作品」都算）；
 * 但机构端 / 教师端照旧看得见 —— 老师上课要拿这些作品讲解。
 * 课堂一结束，它们就自动进平台后台。
 *
 * ⚠️ 这不是一个"顺手加的过滤"，它是那次卡死的解药，别删：
 *   · 课堂没结束时学生**还能继续提交**（画布增量提交允许 SUBMITTED→SUBMITTED）；
 *   · 平台端一「发布到官网」，作品就成 PUBLISHED，而状态机里 `PUBLISHED → PENDING` **不是合法转换**
 *     → 学生再提交只会得到「当前作品状态不允许重新提交」，只能等平台下架（2026-09-26 现场：
 *     15:31 平台发布、15:34 起学生连着 6 次提交全被拒）。
 *   · 课堂一结束后，学生端的提交/保存本来就被**课堂门禁**挡住（403）→
 *     "平台可以发布"与"学生还能提交"从此互斥，怎么点都不会撞。
 *
 * 用法：`sessionIdExpr` 是"取这条作品所属课堂 id"的 SQL 片段（两条链路取得不一样：
 * 画布用 `work.class_session_id`；VibeCoding 要经 `vibecoding_conversations` 绕一下）。
 */
export function inProgressClassroomSql(sessionIdExpr) {
  return `EXISTS (SELECT 1 FROM class_sessions platform_gate`
    + ` WHERE platform_gate.id = ${sessionIdExpr} AND platform_gate.status IN ('PENDING','ACTIVE'))`;
}

/** VibeCoding 作品所属课堂的 id（经 conversation 绕一下）—— 配套 inProgressClassroomSql()。 */
export function vibecodingSessionIdExpr(submissionAlias = 'submission') {
  return `(SELECT conversation.class_session_id FROM vibecoding_conversations conversation WHERE conversation.id = ${submissionAlias}.conversation_id)`;
}

const DELIVERY_MODE_VALUES = ['CANVAS', 'VIBECODING'];

/**
 * 一个课时支持哪些上课类型。
 * 新字段 `delivery_modes` 是数组（画布 + VibeCoding 可同时开，学生端两个入口并列）；
 * 老数据只有单值 `delivery_mode`，这里统一成数组返回，避免每个读取方各写一遍回退逻辑。
 */
export function deliveryModesOf(value) {
  const parsed = parseJson(value?.delivery_modes, null);
  const list = Array.isArray(parsed)
    ? parsed.map((item) => String(item || '').trim().toUpperCase()).filter((item) => DELIVERY_MODE_VALUES.includes(item))
    : [];
  const unique = [...new Set(list)];
  return unique.length ? unique : [value?.delivery_mode || 'CANVAS'];
}

/**
 * 一个**课包**对外提供哪些课堂形式 = 它已发布课时的 `deliveryModes` 并集，按 CANVAS → VIBECODING
 * 的固定序返回（官网那几个参数位的显示顺序依赖它，别改成按课时顺序）。
 *
 * ⚠️ 不能读 `course_series.delivery_mode`：它是课包自己的单值字段，与课时**会不一致** ——
 * 线上就有「series=CANVAS 而它唯一那节课是 VIBECODING」的错配（2026-09-20 用户报：
 * 灵动课程把这种课包显示成「画布课程」）。课包里有几类，以**课时的并集**为准。
 * 一个已发布课时都没有的课包返回空数组，由调用方决定回退成什么。
 */
export function seriesDeliveryModesOf(lessons) {
  const offered = new Set();
  for (const lesson of lessons || []) for (const mode of deliveryModesOf(lesson)) offered.add(mode);
  return DELIVERY_MODE_VALUES.filter((mode) => offered.has(mode));
}

/**
 * 「**这个课时对已发布读取面（机构端 / 学生端 / 官网）可见吗**」的 SQL 判据。
 *
 * 口径（2026-09-20 用户报的一个真 bug 定下来的）：
 *   「更新发布」之前，机构端/学生端/官网**不该**看到这个版本的改动 —— 包括**多了/少了一节课时**。
 *   但原来只有课时的**字段**走快照，**成员与状态**是直接按实时的 `status='PUBLISHED'` 过滤的，
 *   于是新建一节已发布课时，机构端立刻就能在「创建课堂」里选到它（用户原话：
 *   「课包还没发布，在图1机构/老师端却已经能选了」）。
 *
 * 判据（`{%s}` 是课时表的别名，默认 `lesson`）：
 *   · 课包**一节课时都没定格过**（老数据 / 从没「更新发布」过）→ 回退实时：看 `status='PUBLISHED'`
 *     —— 这是既有口径「老数据没有快照 → 回退实时数据」在**课包级**的落点，不能改成按课时判，
 *     否则像线上 S1 那种「9 节已发布里只有 1 节有快照」的课包会当场掉 8 节课时。
 *   · 课包定格过 → 只认**快照里的 status**：没有快照的课时（本次发布之后新建的）一律不可见；
 *     快照里是 DRAFT 的课时（发布时还是草稿）也不可见 —— 两者正是这次要修的泄漏。
 *
 * ⚠️ 机构端能选的课时集合、官网的课时数、学生端的课程列表**必须**共用这一个判据，
 *    否则三个面会互相打脸（这个仓库已经踩过好几次"两套规则不一致"）。
 * ⚠️ 只给**读**面用；平台端的编辑面（`includeAllLessons`）与写路径不要加它 ——
 *    写路径更宽松是**有意**的：一节课时被后来的发布"盖住"之后，已经建好的课堂还得能继续加学生。
 */
export function publishedLessonVisibilitySql(alias = 'lesson') {
  const base = (name) => `(SELECT 1 FROM course_lessons base WHERE base.series_id = ${name}.series_id AND base.published_content IS NOT NULL)`;
  // ⚠️ 这里**不能**回退实时状态：已定格的课包里，没有快照的课时（发布之后新建的）必须不可见。
  const snapOnly = (name) => `COALESCE(CASE WHEN json_valid(${name}.published_content) THEN ${jsonText(`${name}.published_content`, '$.status')} END, '')`;
  return `(
    (NOT EXISTS ${base(alias)} AND ${alias}.status = 'PUBLISHED')
    OR (EXISTS ${base(alias)} AND ${snapOnly(alias)} = 'PUBLISHED')
  )`;
}

/**
 * 读面要给出去的「这节课的状态」= 快照里的 status，**没有快照就回退实时**（老数据口径）。
 *
 * 与上面那个**判可见性**的判据是两件事，别混：
 *   · 可见性：已定格的课包里没有快照 = 不可见（不能回退实时，否则就是这次修的泄漏）；
 *   · 展示值：没有快照 = 沿用实时状态（老数据没有快照，不编一个状态出来）。
 * 两个放一处写，是因为它们都得从同一个 JSON 里取 status —— 各写一遍迟早会漂。
 */
export function publishedLessonStatusSql(alias = 'lesson') {
  return `COALESCE(CASE WHEN json_valid(${alias}.published_content) THEN ${jsonText(`${alias}.published_content`, '$.status')} END, ${alias}.status)`;
}

/**
 * 读面要的「这节课的素材与框体」= 快照里**有哪一档就用哪一档**，缺的档回退实时。
 *
 * ⚠️ 读面与判定**必须共用这一个函数**：学生画布画的框体来自 normalizeProject，而「点生成」时服务端
 *    校验 boxId 用的是生成接口那条路（studentContext → normalizeLesson）—— 两边必须是同一份。
 *    2026-09-21 之前这两处各写一遍：画布读**实时**、判定读**快照**，于是两边指向两批不同的 id，
 *    学生「看得见新框体，点生成却报『生成框体不存在或已不属于本课』」。生产上 17 节课全中
 *    （1-1 那节快照里还有旧 id；其余 16 节快照里根本没这一键，判定侧拿到空数组，点哪个框体都报）。
 *
 * 口径（用户 2026-09-21 定）：**没发布 = 学生那边整体还是上一次发布的那一套，而且必须能正常用；
 *    发布 = 一起换新**（他们发布总在凌晨、那时没有学生上课）。所以：
 *    · 快照里有这一键 → 以快照为准（未发布的改动对学生不可见）；
 *    · 快照里没有这一键 → 回退实时 —— 发布早于「生成框体」这个功能的老快照（生产上 16 节）里
 *      没有这一键，给空数组等于把学生手里的框体全没收，那是同一个 bug 的另一半。
 *    （与第二十四轮「教学素材可见性」那条判据同一个形状：逐键回退。）
 */
async function mergedLessonCanvas(lessonRow, liveCanvas = null, { providerPolicy = null, skipLive = false } = {}) {
  const snapshot = publishedSnapshotOf(lessonRow);
  // liveCanvas === null 且 skipLive 时，调用方已确认快照覆盖了画布三键 —— 不再回查实时表。
  const live = liveCanvas || (skipLive
    ? { capabilities: [], materialGroups: [], generationBoxes: [] }
    : await lessonCanvasConfig(lessonRow?.id, null, providerPolicy));
  // 框体的**显示名**在这一刻现算（见 modelDisplayName 的注释②）：快照里存的是技术名，
  // 运营在后台改了显示名之后，学生那边刷新就该是新名字，不需要重新发布课包。
  // 没配别名时 modelLabel === 真 ID —— 画布上显示的字与以前完全一样（不配就零变化）。
  // ⚠️ 两处都要打标签：`generationBoxes`（画布节点/参数胶囊用它）**与**
  //    `materialGroups[].materials[].snapshot.box`（左侧「课堂素材」面板那行副标题用它，
  //    见 canvasWorkspace 的 boxParamsLabel）—— 少一处就是"右边改了、左边还写着技术名"。
  const policy = providerPolicy || await aiProviderPolicy();
  const labelBox = (box) => (box && box.model ? { ...box, modelLabel: modelDisplayName(policy, box.model) } : box);
  const withLabels = (boxes) => (Array.isArray(boxes) ? boxes.map(labelBox) : boxes);
  const withGroupLabels = (groups) => (Array.isArray(groups) ? groups.map((group) => ({
    ...group,
    materials: Array.isArray(group?.materials)
      ? group.materials.map((material) => (material?.snapshot?.box ? { ...material, snapshot: { ...material.snapshot, box: labelBox(material.snapshot.box) } } : material))
      : group?.materials,
  })) : groups);
  if (!snapshot) return { ...live, materialGroups: withGroupLabels(live.materialGroups), generationBoxes: withLabels(live.generationBoxes) };
  const pick = (key) => (Array.isArray(snapshot[key]) ? snapshot[key] : live[key]);
  return { capabilities: pick('capabilities'), materialGroups: withGroupLabels(pick('materialGroups')), generationBoxes: withLabels(pick('generationBoxes')) };
}

export async function normalizeLesson(value, { includeTeaching = false, asPublished = false, providerPolicy = null } = {}) {
  if (!value) return null;
  // 平台端读实时数据（编辑用）；机构端/学生端/官网读「最近一次更新发布」定格的快照。
  // 老数据没有快照 → 回退实时数据，行为与之前一致。
  const snapshot = asPublished ? publishedSnapshotOf(value) : null;
  // 2026-11-12：发布快照已经带齐 capabilities/materialGroups/generationBoxes 三键时，
  // 读面本来就逐键用快照覆盖 —— 实时表（能力/素材组/素材/框体）再查一遍纯属浪费。
  // 缺任意一键（发布早于「生成框体」的老快照）仍走实时，兼容口径不变。
  const snapshotCoversCanvas = Boolean(snapshot
    && Array.isArray(snapshot.capabilities)
    && Array.isArray(snapshot.materialGroups)
    && Array.isArray(snapshot.generationBoxes));
  const liveCanvas = snapshotCoversCanvas ? null : await lessonCanvasConfig(value.id, null, providerPolicy);
  // 这三档按「有哪档用哪档、缺的档回退实时」合并 —— 与 normalizeProject 共用同一个函数，
  // 读面与判定不会各写一遍（各写一遍正是 2026-09-21 那个 bug 的成因）。
  const merged = snapshot ? { ...snapshot, ...await mergedLessonCanvas(value, liveCanvas, { providerPolicy, skipLive: snapshotCoversCanvas }) } : null;
  const pick = (key, fallback) => (merged && merged[key] !== undefined ? merged[key] : fallback);
  return {
    id: value.id,
    seriesId: value.series_id,
    title: pick('title', value.title),
    summary: pick('summary', value.summary) || '',
    sort: Number(value.sort || 0),
    // ⚠️ status 也走快照（`publishedLessonVisibilitySql` 就是按快照里的它判可见的）。
    //    否则会出现「这节课能被机构端看到、但它的 status 显示成实时值（比如 ARCHIVED）」这种自相矛盾；
    //    机构端详情原来还据此又过滤了一次，于是把「快照说已发布、实时被下掉」的课时直接滤没了。
    status: pick('status', value.status),
    durationMinutes: Number(pick('durationMinutes', value.duration_minutes) || 0),
    promptPackAssetId: value.prompt_pack_asset_id || null,
    outcomePackAssetId: value.outcome_pack_asset_id || null,
    lessonContent: pick('lessonContent', value.lesson_content) || '',   // P5-W05
    // 老字段（第一种类型）保留给既有读取方；新代码一律读 deliveryModes
    deliveryMode: pick('deliveryMode', value.delivery_mode || 'CANVAS'),
    deliveryModes: pick('deliveryModes', deliveryModesOf(value)),
    // 每个学生的算力上限（分）；null = 平台没配（不拦，只记账）
    perStudentBudgetFen: (() => { const raw = pick('perStudentBudgetFen', value.per_student_budget_fen); return raw === null || raw === undefined ? null : Number(raw); })(),
    platformBudgetFen: (() => { const raw = pick('platformBudgetFen', value.platform_budget_fen); return raw == null ? null : Number(raw); })(),
    classroomConfig: pick('classroomConfig', parseJson(value.classroom_config, {})) || {},
    canvasTemplateSnapshot: pick('canvasTemplateSnapshot', parseJson(value.canvas_template_snapshot, {})) || {},
    capabilities: merged ? merged.capabilities : liveCanvas.capabilities,
    materialGroups: merged ? merged.materialGroups : liveCanvas.materialGroups,
    generationBoxes: merged ? merged.generationBoxes : liveCanvas.generationBoxes,
    // 教学素材是教师备课资料：只有机构端/平台端显式要求时才下发，学生端与公开接口一律不带。
    ...(includeTeaching ? { teachingGroups: await teachingGroupsFor(value.id, merged) } : {}),
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  };
}
const GENERATION_BOX_MODALITIES = Object.freeze(['TEXT', 'IMAGE', 'VIDEO', 'MUSIC']);
const MAX_GENERATION_BOXES = 20;
// 生成框体在素材表里的类型：框体就是一种素材，和图片/视频/提示词一起排在同一条顺序里。
export const GENERATION_BOX_MATERIAL_TYPE = 'GENERATION_BOX';

export async function aiProviderPolicy() {
  return parseJson((await arow('SELECT ai_provider_policy FROM platform_settings WHERE id=1'))?.ai_provider_policy, {});
}

/**
 * 模型显示名（2026-09-23 用户口径）：「AI 能力与价格 → 模型显示名」里运营给模型取的别名。
 * 解析顺序：**别名 → 调用方给的兜底（一般是「读取模型」拿到的上游名）→ 原始 ID**。
 *
 * ⚠️ 三条约束，改之前先读：
 *   ① 只影响**给人看的字样**，不改任何调用参数（发给上游的永远是 `box.model` / `channel.model` 那个真 ID）；
 *   ② 必须**在每次下发时现算**，不能存进课包快照 / 框体里 —— 否则运营改完名字，学生那边读到的还是快照里
 *      那份旧名（他会以为"改了没用"）。与第二十八轮『生产 CMS 存的是老字符、靠映射才换得动』同一类坑：
 *      **显示层的东西要在显示的那一刻算**；
 *   ③ 没配别名时返回原来的东西（ID 或兜底名）—— 也就是"不配就一点变化都没有"。
 */
export function modelDisplayName(policy, modelId, fallback = '') {
  const id = String(modelId || '').trim();
  if (!id) return '';
  const alias = policy?.modelDisplayNames?.[id];
  return String(alias || fallback || id).trim() || id;
}

/** 某模态 + 某模型的有效能力（比例/清晰度/时长/音频/首帧）；框体保存校验与下发共用同一套取值。 */
export async function generationBoxCapabilities(modality, modelId, policy = null) {
  const key = String(modality || '').toUpperCase();
  const channel = modalityChannel(policy || await aiProviderPolicy(), key);
  const model = String(modelId || '').trim() || String(channel?.model || '').trim();
  return effectiveCapabilities(channel, key, model);
}

function uniqueBoxId(value, seen) {
  const candidate = String(value || '').trim();
  if (/^[A-Za-z0-9_-]{1,64}$/.test(candidate) && !seen.has(candidate)) { seen.add(candidate); return candidate; }
  let next = id('box');
  while (seen.has(next)) next = id('box');
  seen.add(next);
  return next;
}

/**
 * 单个生成框体归一化：每个框体单独配模型与生成参数，学生端按顺序逐个生成、每个框体只生成一次。
 * strict=true 用于管理员保存：非法取值当场抛错（错误码 INVALID_GENERATION_CONFIG），不再静默丢弃；
 * strict=false 用于下发：非法取值回落到该模型支持的第一个取值，坏数据不下发到学生端。
 */
export async function normalizeGenerationBox(raw, { strict = false, policy = null, index = 0, id: fallbackId = '' } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const providerPolicy = policy || await aiProviderPolicy();
  const modality = String(raw.modality || '').trim().toUpperCase();
  const invalid = (message) => { if (strict) throw Object.assign(new Error(message), { code: 'INVALID_GENERATION_CONFIG' }); };
  if (!GENERATION_BOX_MODALITIES.includes(modality)) { invalid(`第 ${index + 1} 个生成框体的类型无效`); return null; }
  const model = String(raw.model || '').trim().slice(0, 120);
  const capabilities = await generationBoxCapabilities(modality, model, providerPolicy);
  const box = {
    id: String(fallbackId || '').trim() || uniqueBoxId(raw.id, new Set()),
    title: String(raw.title || '').trim().slice(0, 60) || `素材${index + 1}`,
    modality,
    model,
    prompt: String(raw.prompt || '').slice(0, 2000),
    assetUrl: String(raw.assetUrl || '').trim().slice(0, 2000),
  };
  // 比例 / 清晰度只对图片与视频有意义（音乐只有生成模式，能力里也没有这些字段）
  if (modality === 'IMAGE' || modality === 'VIDEO') {
    const rawRatio = String(raw.aspectRatio ?? '').trim();
    const submittedRatio = normalizeAspectRatio(rawRatio);
    // 写了但解析不出来的比例属于填错，不能静默换成别的值。
    if (rawRatio && !submittedRatio) invalid(`框体「${box.title}」的生成比例「${rawRatio.slice(0, 20)}」格式不对（示例：16:9、9:16）`);
    if (submittedRatio && capabilities.aspectRatios.length && !capabilities.aspectRatios.includes(submittedRatio)) {
      invalid(`框体「${box.title}」的生成比例「${submittedRatio}」不在当前模型支持范围内（可用：${capabilities.aspectRatios.join('、')}）`);
      box.aspectRatio = capabilities.aspectRatios[0];
    } else {
      // 平台不填＝不指定：留给学生在画布课堂里自己选；生成时按学生选的值发，服务端仍按模型能力校验。
      box.aspectRatio = submittedRatio || '';
    }
    const submittedResolution = String(raw.resolution ?? '').trim();
    if (submittedResolution && capabilities.resolutions.length && !capabilities.resolutions.includes(submittedResolution)) {
      invalid(`框体「${box.title}」的清晰度「${submittedResolution}」不在当前模型支持范围内（可用：${capabilities.resolutions.join('、')}）`);
      box.resolution = capabilities.resolutions[0];
    } else {
      box.resolution = submittedResolution || '';
    }
    // 学生端要按模型能力渲染「自己选参数」的下拉框，可选值随框体一起下发。
    box.paramOptions = { aspectRatios: [...capabilities.aspectRatios], resolutions: [...capabilities.resolutions] };
    // 生图框体也有"生成方式"：文生图（不给参考）/ 图生图（给参考）。与视频那条同一套字段与语义
    // （用户 2026-09-21：「如果视频可以做到，生图框体也同样有文生图和图生图的模式」）。
    if (modality === 'IMAGE') {
      const imageModes = Array.isArray(capabilities.inputModes) && capabilities.inputModes.length ? capabilities.inputModes : [''];
      box.inputModes = [...imageModes];
      const wanted = normalizeInputModeValue(raw.inputMode);
      box.inputMode = wanted && imageModes.includes(wanted) ? wanted : '';
      box.inputModeLabel = inputModeShortLabel(box.inputMode, 'IMAGE');
      box.paramOptions.inputModes = [...imageModes];
    }
  }
  if (modality === 'MUSIC') {
    // 音乐只有「生成模式」：歌词生音乐（学生直接写词）/ 描述生音乐（平台代写词）。
    // 时长由模型决定，上游不接受时长参数，所以这里不提供该字段。
    const mode = String(raw.mode || '').trim().toUpperCase();
    box.mode = MUSIC_MODES.includes(mode) ? mode : MUSIC_MODES[0];
    // 模型声明里如果只支持一种模式，就跟着模型走，避免配出模型做不了的组合。
    const supported = Array.isArray(capabilities.modes) && capabilities.modes.length ? capabilities.modes : [...MUSIC_MODES];
    if (!supported.includes(box.mode)) box.mode = supported[0];
    return box;
  }
  if (modality === 'VIDEO') {
    const submitted = raw.durationSeconds === undefined || raw.durationSeconds === null || raw.durationSeconds === '' ? null : Number(raw.durationSeconds);
    // 平台不填＝不指定，留给学生自己选时长。
    let durationSeconds = submitted;
    if (submitted !== null) {
      if (!Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 600) {
        invalid(`框体「${box.title}」的视频时长「${String(raw.durationSeconds ?? '').slice(0, 20)}」必须是 1–600 的整数秒`);
        durationSeconds = capabilities.durations[0] || 5;
      } else if (capabilities.durations.length && !capabilities.durations.includes(durationSeconds)) {
        invalid(`框体「${box.title}」的视频时长「${durationSeconds}秒」不在当前模型支持范围内（可用：${capabilities.durations.join('、')}秒）`);
        durationSeconds = capabilities.durations[0];
      }
    }
    box.durationSeconds = durationSeconds;
    // 含音频三态：null＝学生自选，true/false＝平台定了（模型不支持音频时只能是不带音频）。
    box.audio = raw.audio === undefined || raw.audio === null ? null : (raw.audio === true && capabilities.audio === true);
    // 输入画面支持方式（可多选）：只能图生（不支持纯文本）时才要求必须给首帧。
    // ⚠️ 这是**模型声明支持的**（来自渠道/模型能力），不是本节课选的那种 —— 本节课锁的那种叫
    //    `inputMode`（单数，见下面）。两人分工：`inputModes` 回答"能不能"，`inputMode` 回答"这节课就要哪种"。
    box.inputModes = Array.isArray(capabilities.inputModes) ? capabilities.inputModes : ['TEXT'];
    // 本节课锁定的生成方式（单数；'' = 不锁、按连接与模型自选）。
    // 用户 2026-09-21 的口径：「文生视频 / 图生视频 / 首尾帧 / 全能参考是**完全不一样的概念**」——
    // 连几张图**不等于**就是首尾帧（连 2 张也可能要"全能参考"），所以必须由课包显式定，
    // 不能靠客户端"连了几条线"去推。只能从模型声明支持的方式里挑，挑不中就当没锁。
    const wantedMode = normalizeInputModeValue(raw.inputMode);
    // 「文生视频 / 全能参考（自动）」是**课包层的组合锁**，模型不会声明它 —— 所以单独放行，
    // 不能拿 `inputModes.includes()` 去判（那样它会被当成"挑不中"而静默退回"学生自选"）。
    const isAutoTextOmni = wantedMode === AUTO_TEXT_OMNI_MODE;
    box.inputMode = (isAutoTextOmni || (wantedMode && box.inputModes.includes(wantedMode))) ? wantedMode : '';
    box.inputModeLabel = inputModeShortLabel(box.inputMode, modality);
    // 「连过来的音频怎么用」——**也由课包锁**（用户 2026-09-21 口径：只要两档，驱动那档叫「对口型」）：
    //   LIP_SYNC（默认）= 第一条音频当驱动（画面跟着它动，上游缺省还会把这段音频留在产物里）；
    //   VOICE_REFERENCE = 只借音色，不驱动画面。
    // 留空/不认识 → LIP_SYNC：旧课包没配过这个字段，行为与改造前一致（那时就是第一条当驱动）。
    box.audioRole = normalizeAudioRole(raw.audioRole);
    box.audioRoleLabel = audioRoleShortLabel(box.audioRole);
    // 锁定后"要不要画面"跟着锁定那种走：文生视频不给画面、图生/首尾帧必须给画面、全能参考给素材
    if (isAutoTextOmni) {
      // 「文生 / 参考（自动）」：画布上**只保留"文生"与"参考"两档**，永远不出现首帧/尾帧槽 ——
      // 学生怎么连都只会变成参考，不会掉进首尾帧（用户 2026-11-02 的要求）。
      box.inputModes = box.inputModes.filter((mode) => mode === 'TEXT' || mode === 'OMNI_REFERENCE');
      box.requiresFirstFrame = false;
    } else {
      box.requiresFirstFrame = requiresFirstFrameFor(box.inputMode ? [box.inputMode] : box.inputModes);
    }
    box.paramOptions = { ...(box.paramOptions || {}), durations: [...capabilities.durations], audio: capabilities.audio === true };
  }
  return box;
}

export async function normalizeGenerationBoxes(value, { strict = false, policy = null } = {}) {
  const list = Array.isArray(value) ? value.slice(0, MAX_GENERATION_BOXES) : [];
  const providerPolicy = policy || await aiProviderPolicy();
  const seen = new Set();
  return (await amap(list, async (raw, index) => {
    const box = await normalizeGenerationBox(raw, { strict, policy: providerPolicy, index });
    if (!box) return null;
    if (seen.has(box.id)) box.id = uniqueBoxId('', seen);
    else seen.add(box.id);
    return box;
  })).filter(Boolean);
}

// 框体在素材表里存的是 snapshot.box（模型与参数）+ snapshot.content（预填提示词）。
export async function boxFromMaterial(material, index = 0, providerPolicy = null) {
  if (!material || String(material.materialType || material.material_type || '').toUpperCase() !== GENERATION_BOX_MATERIAL_TYPE) return null;
  const snapshot = material.snapshot && typeof material.snapshot === 'object' ? material.snapshot : {};
  const raw = snapshot.box && typeof snapshot.box === 'object' ? snapshot.box : {};
  const box = await normalizeGenerationBox(raw, { index, id: material.id, policy: providerPolicy });
  if (!box) return null;
  box.id = material.id;
  box.title = String(material.title || box.title).trim().slice(0, 60) || box.title;
  box.prompt = String(snapshot.content || '').slice(0, 2000);
  box.assetUrl = String(material.assetUrl || material.asset_url || '').trim().slice(0, 2000);
  return box;
}

/**
 * 已发布内容快照：平台端编辑的是实时数据，机构端/学生端/官网读的是最近一次「更新发布」定格的这份。
 * 老数据没有快照 → 回退实时数据（行为不变）。
 */
function publishedSnapshotOf(value) {
  const parsed = parseJson(value?.published_content, null);
  return parsed && typeof parsed === 'object' ? parsed : null;
}

export async function lessonCanvasConfig(lessonId, override = null, providerPolicy = null) {
  if (override && Array.isArray(override.materialGroups)) {
    const groups = override.materialGroups;
    const generationBoxes = [];
    for (const group of groups) {
      for (const material of (group.materials || [])) {
        const box = await boxFromMaterial(material, generationBoxes.length, providerPolicy);
        if (box) generationBoxes.push({ ...box, groupId: group.id, groupTitle: group.title });
      };
    };
    return { capabilities: override.capabilities?.length ? override.capabilities : ['text'], materialGroups: groups, generationBoxes };
  }
  if (!lessonId) return { capabilities: ['text'], materialGroups: [], generationBoxes: [] };
  const capabilities = (await arows('SELECT capability FROM course_lesson_capabilities WHERE lesson_id=? ORDER BY capability', [lessonId])).map((item) => item.capability);
  const groups = await amap((await arows('SELECT * FROM course_lesson_material_groups WHERE lesson_id=? ORDER BY sort, created_at', [lessonId])), async (group) => ({
    id: group.id, title: group.title, sort: Number(group.sort || 0), materials: (await arows('SELECT * FROM course_lesson_materials WHERE group_id=? ORDER BY sort, created_at', [group.id])).map((item) => ({
      id: item.id, title: item.title, description: item.description || '', materialType: item.material_type || 'NOTE', assetUrl: item.asset_url || null, snapshot: parseJson(item.snapshot, {}), sort: Number(item.sort || 0),
    })),
  }));
  // 生成框体就是素材表里 type=GENERATION_BOX 的素材：顺序跟着素材走，
  // 这里摊平成一条列表供生成链路（按框体取模型/参数、每框体一次）使用。
  const generationBoxes = [];
  for (const group of groups) {
    for (const material of (group.materials || [])) {
      const box = await boxFromMaterial(material, generationBoxes.length);
      if (box) generationBoxes.push({ ...box, groupId: group.id, groupTitle: group.title });
    };
  };
  return {
    capabilities: capabilities.length ? capabilities : ['text'],
    materialGroups: groups,
    generationBoxes,
  };
}

// 教学素材：教师备课资料，学生端不可见、不进入画布。
/**
 * 教学素材的**在线预览**信息（2026-09-15，口径 A：机构/老师只能在线看、不给下载入口）。
 * - previewKind 决定前端用什么渲染：VIDEO / PDF / IMAGE / AUDIO / OFFICE / OTHER；
 * - previewUrl 带**短时签名票据**（1 小时）—— 老师直接点开即可预览，把链接转给别人也很快失效；
 * - OFFICE（PPT/DOCX）由服务端转成 PDF 再把 PDF 发出去，**原始文件不出服务器**。
 * ⚠️ 视频/PDF 只要浏览器能渲染就拦不住录屏/截屏，这是 web 的物理限制，见 materialPreview.js。
 */
export async function previewInfoFor(fileAssetId) {
  const id = String(fileAssetId || '').trim();
  if (!id) return { previewKind: null, previewMode: null, previewUrl: null };
  const file = await arow('SELECT mime_type, file_name FROM file_assets WHERE id=?', [id]);
  if (!file) return { previewKind: null, previewMode: null, previewUrl: null };
  const { ticket } = signPreviewTicket(id);
  return {
    previewKind: previewKindFor({ mimeType: file.mime_type, fileName: file.file_name }),
    // 形态（2026-09-25）：PPT 走**放映**（一屏一张 + 缩略图条），Word/PDF 仍连续滚动阅读。
    // 两者背后都是转换出来的 PDF，但"PPT 形式"只能靠放映形态给 —— 见 materialPreview.js。
    previewMode: previewModeFor({ mimeType: file.mime_type, fileName: file.file_name }),
    previewUrl: `/api/org/file-assets/${encodeURIComponent(id)}/preview?t=${encodeURIComponent(ticket)}`,
    // 原生渲染（2026-09-25 用户口径「我需要的原生渲染效果」）：`.pptx` 给一条**取原始文件**的
    // 受权地址，前端用 pptx-preview 自己解析并画成幻灯片（右缩略图在左、放映无杂项、保真）。
    // 非 pptx（.ppt 老二进制 / docx / xlsx / pdf）不给 —— 前端照旧走上面那条转好的 PDF。
    sourceUrl: canRenderNatively({ mimeType: file.mime_type, fileName: file.file_name })
      ? `/api/org/file-assets/${encodeURIComponent(id)}/preview-source?t=${encodeURIComponent(ticket)}`
      : null,
  };
}

/**
 * 教学素材的对外形态（2026-09-17 修）。
 *
 * 发布快照里的 teachingGroups 是**定格**的：标题、说明、排序都按发布那一刻算，这是对的。
 * 但 `previewUrl` 绝不能跟着定格 —— 那里面是**短时签名票据**，冻进快照就成了
 * 「发布 1 小时后永久失效的死链」。2026-09-17 的故障就是这么来的：
 * 老师点预览 → 票据早过期 → 回落到会话鉴权 → iframe 带不了鉴权头 → 用 cookie 兜底
 * → 浏览器里恰好是学生会话 → 报出「教学素材仅教师可见」这条驴唇不对马嘴的错。
 *
 * 所以：内容取快照，`previewKind / previewUrl` 一律**现签**。
 */
async function teachingGroupsFor(lessonId, snapshot) {
  const frozen = snapshot && Array.isArray(snapshot.teachingGroups) ? snapshot.teachingGroups : null;
  if (!frozen) return (await lessonTeachingMaterials(lessonId)).teachingGroups;
  return await amap(frozen, async (group) => ({
    ...group,
    assets: await amap((Array.isArray(group.assets) ? group.assets : []), async (asset) => (
      asset.fileAssetId
        ? { ...asset, ...await previewInfoFor(asset.fileAssetId) }
        // 没有 file_asset_id 的素材本来就没有可预览的文件：把快照里可能残留的地址清掉，
        // 宁可前端显示「暂不支持在线预览」，也不要发一条指不回去的链接。
        : { ...asset, previewKind: null, previewUrl: null }
    )),
  }));
}

export async function lessonTeachingMaterials(lessonId) {
  if (!lessonId) return { teachingGroups: [] };
  const groups = await amap((await arows('SELECT * FROM course_lesson_teaching_groups WHERE lesson_id=? ORDER BY sort, created_at', [lessonId])), async (group) => ({
    id: group.id, title: group.title, sort: Number(group.sort || 0),
    assets: await amap((await arows('SELECT * FROM course_lesson_teaching_assets WHERE group_id=? ORDER BY sort, created_at', [group.id])), async (item) => ({
      id: item.id, title: item.title, description: item.description || '', assetType: item.asset_type || 'FILE',
      assetUrl: item.asset_url || null, fileAssetId: item.file_asset_id || null, sort: Number(item.sort || 0),
      ...await previewInfoFor(item.file_asset_id),
    })),
  }));
  return { teachingGroups: groups };
}

/**
 * 课包「可见范围」（2026-09-16 用户口径：三值改两值）。
 * **公开** = 课程广场 + 授权机构都可以；**私有** = 不对外。
 * 老的两个值（ALL_ORGS=上架课程广场 / ASSIGNED_ORGS=仅授权机构）在入口处**照旧收下**并映射成
 * PUBLIC —— 它们本来只差「上不上广场」这一件事，现在合并了；直接报 400 只会让老前端与
 * 历史守卫无谓地红，所以这里做归一化而不是拒绝。
 */
/**
 * 登录名格式（2026-09-16 用户口径）：**只允许英文与数字**（可以带 . _ -）。
 * 口径原话：「登录名现在可以填中文，应该是只能英文、数字」。
 * 为什么保留 . _ - ：历史账号与守卫里已经有 p4-o14-student / teacher-1 这类名字，
 * 一刀切只留字母数字会把它们连同生产账号一起挡在门外。
 * 不允许空格、中文、@ 等 —— 那些正是会被认错、打不出来的字符。
 */
export const LOGIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/;

/** 校验并返回登录名；不合法就报错（错误码 INVALID_LOGIN_FORMAT，前端据此给中文提示）。 */
export function normalizeLogin(value, field = '登录名') {
  const login = String(value ?? '').trim();
  // 空值沿用通用校验码（与原来的 nonEmptyString 一致），只有『格式不对』才是新码
  if (!login) throw errors.badRequest(`${field}不能为空`);
  if (!LOGIN_PATTERN.test(login)) {
    throw errors.badRequest(`${field}只能用英文和数字（可带 . _ -），2-50 位`, 'INVALID_LOGIN_FORMAT');
  }
  return login;
}

/**
 * 登录名全局唯一（忽略大小写）。
 * 口径：不同用户不能同登录名 —— 大小写不同也算同一个（`Zhang` 与 `zhang` 会被人认成一个人）。
 * 软删除的账号**仍然占着**这个登录名（它们还在库里，放行会造成两个同登录名的账号）。
 */
export async function assertLoginAvailable(login, { excludeUserId = null } = {}) {
  const clash = await arow('SELECT id,login,display_name FROM users WHERE LOWER(login)=LOWER(?) AND (? IS NULL OR id<>?) LIMIT 1', [login, excludeUserId, excludeUserId]);
  if (clash) throw errors.conflict(`登录名「${login}」已被占用（${clash.display_name || clash.login}）`, 'LOGIN_EXISTS');
}

/**
 * 姓名**不要求唯一**（2026-10-25 用户口径：
 * 「名字现在也不能同名，但是实际上机构里是可能招到同名的学生的。登录账号是肯定要唯一性的。」）。
 *
 * 账号的唯一标识只有 `login`（全局唯一、忽略大小写，见 `assertLoginAvailable`）；
 * 显示姓名允许同机构/同角色重名 —— 真实机构会有同名同姓的学生，列表与选择器都同时展示登录名。
 *
 * ⚠️ 别再恢复"按 display_name 查重"：原来那条 `assertDisplayNameAvailable` 已删除
 *    （错误码 `DISPLAY_NAME_EXISTS` 一并下线）；需要区分人时看登录名，不是拦创建。
 */

export const SERIES_VISIBILITIES = Object.freeze(['PUBLIC', 'PRIVATE']);

export function normalizeSeriesVisibility(value) {
  const raw = String(value ?? '').trim().toUpperCase();
  if (raw === 'ALL_ORGS' || raw === 'ASSIGNED_ORGS') return 'PUBLIC';
  return SERIES_VISIBILITIES.includes(raw) ? raw : null;
}

/**
 * 平台→机构授权的到期时间：**跟机构的合同日期走**（2026-09-16 用户口径）。
 *
 * 口径原话：平台给机构授权次数时「还需要填有效期，这里有效期不需要，跟机构创建的合同日期同步即可」。
 * 所以授权不再有自己单独的有效期：合同续了，授权自动跟着续（见 syncAssignmentExpiryForOrg）。
 * 返回 null 表示这家机构没有合同到期日 —— 此时授权不设到期（与 assignmentActiveSql 的语义一致）。
 */
export async function contractExpiryForOrg(orgId) {
  return (await arow('SELECT contract_expires_at FROM organizations WHERE id=?', [String(orgId || '')]))?.contract_expires_at || null;
}

/**
 * 机构的合同日期变了（续签 / 改期）→ 它的**有效**授权一起跟过去。
 * 契约：授权有效期 = 合同到期日，所以这里不做任何「取更晚的那个」之类的小聪明 ——
 * 合同怎么改，授权就怎么变，这才叫「同步」。
 */
export async function syncAssignmentExpiryForOrg(orgId, expiresAt = null) {
  return await aq("UPDATE course_assignments SET expires_at=? WHERE org_id=? AND status='ACTIVE'", [expiresAt, String(orgId || '')]);
}

/**
 * 课包归一化。
 *
 * `includeEstimatedCredits`（2026-09-18 用户口径：算力预估是**平台内部口径**，只有平台自己能看）：
 * 这个字段默认**不下发** —— 它落在 `estimated_credits_per_person` 列里，单位是**分/人**
 * （与成本账一致，不再是「积分」）。官网公开接口（`/api/public/course-series*`）、机构端、学生端
 * 都在这里读同一份归一化，所以把开关做成**默认关闭、平台端显式打开**：
 *   · 平台端读取面（平台课包详情/列表/写入回执）→ `includeEstimatedCredits: true`（见 admin/courses.js）；
 *   · 其它所有调用方（公开/机构/学生）→ 什么都不用改，自动不带这个内部成本字段。
 * 反过来做（默认带、公开侧逐个剥）漏一个调用点就是一个对外泄漏，而且加新公开端点的人不会记得剥。
 */
export async function normalizeSeries(value, { includeLessons = false, orgId = null, includeAllLessons = false, parseTags = true, includeTeaching = false, asPublished = false, includeEstimatedCredits = false, lessonCount: precomputedLessonCount = null, assignment: precomputedAssignment = undefined, lessons: preloadedLessons = null, providerPolicy = null } = {}) {
  // 课包字段同样支持草稿隔离：机构端/学生端/官网读「更新发布」时的快照
  const seriesSnapshot = asPublished ? publishedSnapshotOf(value) : null;
  const snapPick = (key, fallback) => (seriesSnapshot && seriesSnapshot[key] !== undefined ? seriesSnapshot[key] : fallback);
  if (!value) return null;
  let tags = [];
  if (parseTags) {
    try {
      const parsed = value.tags ? JSON.parse(value.tags) : [];
      tags = Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      tags = [];
    }
  }
  // 课时的**成员与状态**怎么取：
  //   · 平台端编辑面（includeAllLessons）不加任何过滤；
  //   · 已发布读取面（asPublished，机构端/学生端/官网）走快照判据 —— 没「更新发布」就看不到
  //     新增或改了状态的课时（见 publishedLessonVisibilitySql 的长注释）；
  //   · 其余调用方（asPublished:false 且没要全部课时）维持原样：只按实时状态过滤。
  const lessonFilter = includeAllLessons
    ? ''
    : asPublished
      ? ` AND ${publishedLessonVisibilitySql('lesson')}`
      : " AND lesson.status = 'PUBLISHED'";
  const result = {
    id: value.id,
    title: snapPick('title', value.title),
    description: snapPick('description', value.description || ''),
    coverImageUrl: snapPick('coverImageUrl', value.cover_image_url || null),
    coverAssetId: snapPick('coverAssetId', value.cover_asset_id || null),
    priceFen: Number(snapPick('priceFen', value.price_fen) || 0),
    validityDays: Number(value.validity_days || 0),
    // 算力预估（分/人）：**平台内部口径**，只有平台端读取面（includeEstimatedCredits）才下发。
    // 不放进公开面是用户口径（2026-09-18）；平台端的「预估 vs 实际」对比读它在
    // admin/course-series/:id/detail 的 computeEstimate（services/courseEstimate.js）。
    ...(includeEstimatedCredits ? { estimatedCreditsPerPerson: Number(value.estimated_credits_per_person || 0) } : {}),
    gradeRange: value.grade_range || '',
    ownerType: value.owner_type,
    orgId: value.org_id || null,
    // ⚠️ 2026-09-26 审计：这三个字段在快照里都**写了**，但读的时候原来只看实时列 ——
    //    于是改完标签/年级区间不点「更新发布」，机构端与官网立刻就看到了（草稿隔离在这三个字段上静默失效）。
    //    tags / gradeRange 改走快照（老快照没这两个键时 snapPick 自动回退实时，行为不变）；
    //    visibility 是**访问控制位**，有意保持实时：撤权不能等一次版本发布。
    tags: snapPick('tags', parseJson(value.tags, [])),
    gradeRange: snapPick('gradeRange', value.grade_range || ''),
    visibility: value.visibility,
    version: value.version,
    // 平台课包库存（可授权出去的次数池）；机构能拿到多少由 course_assignments.quota_total 决定
    stockTotal: Number(snapPick('stockTotal', value.stock_total) || 0),
    sort: Number(value.sort || 0),
    status: value.status,
    // 课包类型（2026-09-24）：NORMAL 普通 / EXPERIENCE 体验课包。
    // 与其它字段一样走快照取值（机构端/学生端/官网读的是"更新发布"那一版）；
    // 认不出来的值一律按 NORMAL —— 老数据没有这一列时不会突然变成体验课包。
    seriesType: ['NORMAL', 'EXPERIENCE'].includes(String(snapPick('seriesType', value.series_type) || '').toUpperCase())
      ? String(snapPick('seriesType', value.series_type)).toUpperCase()
      : 'NORMAL',
    // 是否计入「普通课」次数池子（2026-11-10 用户口径）：普通课默认 1，成人/商家等独立课程为 0；
    // 体验课包恒 false。⚠️ 这是**池子归属**的结构位（同 visibility），有意读**实时列**、不走快照：
    // 改标记必须立刻影响节数与授权，不能等一次「更新发布」。类型也看实时值 —— 否则
    // 「先改成普通课、还没发布」时表单会把刚勾上的开关显示回未勾选。
    includeInNormalPool: String(value.series_type || '').toUpperCase() !== 'EXPERIENCE'
      && Number(value.include_in_normal_pool ?? 1) !== 0,
    marketplaceStatus: value.marketplace_status,
    // 算力池：**每个学生在这个课包上的总预算**（分，5000 = 50 元）；留空 = 不限制、只记账。
    // ⚠️ 2026-09-18：这条注释原来说"闸门在应用侧（services/computePool.js）"——**那个池子闸门已退役**
    //    （恒 unlimited 的兼容桩与空壳断言都删了；学生额度改成"只留一套按钱的"课堂上限，
    //    见 services/sessionCostCap.js）。这个字段现在是**平台端的参考值**，没有闸门在读它。
    // ⚠️ 它属于**平台内部成本口径**（同 estimatedCreditsPerPerson），所以跟它一起只发给平台端读取面：
    //    公开面 / 机构端 / 学生端都不该看到（用户口径：算力预估与预算是内部展示，只有平台自己能看）。
    ...(includeEstimatedCredits ? {
      perStudentBudgetFen: (() => {
        const raw = snapPick('perStudentBudgetFen', value.per_student_budget_fen);
        return raw === null || raw === undefined ? null : Number(raw);
      })(),
    } : {}),
    // P5-W05 课程资料核验字段
    difficultyLevel: snapPick('difficultyLevel', value.difficulty_level != null ? Number(value.difficulty_level) : null),
    ageRangeMin: value.age_range_min != null ? Number(value.age_range_min) : null,
    ageRangeMax: value.age_range_max != null ? Number(value.age_range_max) : null,
    tags,
    deliveryMode: value.delivery_mode || 'CANVAS',
    lessonCount: Number.isInteger(precomputedLessonCount)
      ? precomputedLessonCount
      : await acount(`SELECT COUNT(*) AS n FROM course_lessons lesson WHERE lesson.series_id = ?${lessonFilter}`, [value.id]),
    createdAt: value.created_at,
    updatedAt: value.updated_at,
  };
  if (orgId) {
    // 调用方（getStudentCourses）主查询已经 LEFT JOIN 出授权行时直接复用，避免每课包重查一次。
    const assignment = precomputedAssignment !== undefined
      ? precomputedAssignment
      : await arow("SELECT status, expires_at FROM course_assignments WHERE series_id = ? AND org_id = ?", [value.id, orgId]);
    result.assignedToCurrentOrg = assignmentIsActive(assignment);
    result.assignmentExpiresAt = assignment?.expires_at || null;
  }
  if (includeLessons) {
    // 2026-11-12：调用方（可访问课程列表）一次批量取好课时行时直接用，
    // 不再每个系列各查一次；providerPolicy 也由调用方每请求只取一次。
    const lessonRows = Array.isArray(preloadedLessons)
      ? preloadedLessons
      : await arows(`SELECT * FROM course_lessons lesson WHERE lesson.series_id = ?${lessonFilter} ORDER BY lesson.sort, lesson.created_at`, [value.id]);
    result.lessons = await amap(lessonRows, async (lesson) => await normalizeLesson(lesson, { includeTeaching, asPublished, providerPolicy }));
  }
  return result;
}

// 2026-09-13 批次 D：`normalizeClass` 已删除 —— 班级退场后它没有调用方了，
// 而且它内部还查 class_members / class_curriculum_items 这两张历史表，留着会让人以为班级逻辑还活着。
// 课堂的规范化函数是 normalizeSession（四态）与 normalizeSessionStudent（六态）。

export function normalizeSession(value) {
  if (!value) return null;
  const SESSION_STATUS_LABELS = { PENDING: '待上课', ACTIVE: '上课中', ENDED: '已结束', DISSOLVED: '已解散' };
  return {
    id: value.id,
    title: value.title || null,
    // 2026-09-13（批次 B）：课堂自带课包与负责老师，班级退场后不再依赖 class_id
    classId: value.class_id || null,
    seriesId: value.series_id || null,
    seriesTitle: value.series_title || null,
    teacherId: value.teacher_id || null,
    teacherName: value.teacher_name || null,
    lessonId: value.lesson_id || null,
    lessonTitle: value.lesson_title || null,
    lessonSort: value.lesson_sort === null || value.lesson_sort === undefined ? null : Number(value.lesson_sort),
    sessionKind: value.session_kind || 'REGULAR',
    deliveryMode: value.delivery_mode || 'CANVAS',
    status: value.status,
    statusLabel: SESSION_STATUS_LABELS[value.status] || value.status,
    studentCount: value.student_count === undefined ? undefined : Number(value.student_count || 0),
    // 2026-09-13（P4 删积分）：sessionCreditCap / consumedCreditsTotal 不再对外返回
    aiPaused: !!value.ai_paused,
    // 2026-09-18（用户口径，两次更正后的最终口径）：这里**不再对外返回任何额度字段**。
    //   · `studentCallCap`（按**次数**的课堂上限）已退役；
    //   · 按钱的观测额度（`student_cost_cap_fen`）**也不下发**：「学生算力额度的设置目前
    //     都是不真拦，都是给我们内部看的」—— normalizeSession 的消费方含**学生端**负载
    //     （`studentContext.buildStudentContext().activeSessions`），所以字段一律不出这里。
    //   老师端/平台端要看那份数字，读课堂详情里的 `runtime.costCap` / `students[].ai.costCap`
    //   （见 services/classroomSessions.js，`enforced` 恒 false）。
    capabilities: {
      allowText: value.allow_text === undefined ? true : !!value.allow_text,
      allowImage: !!value.allow_image,
      allowMusic: !!value.allow_music,
      allowVideo: !!value.allow_video,
      allowPodcast: !!value.allow_podcast,
      allowDubbing: !!value.allow_dubbing,
    },
    startedBy: value.started_by || null,
    startedAt: value.started_at || null,
    endedBy: value.ended_by || null,
    endedAt: value.ended_at || null,
    endedReason: value.ended_reason || null,
    createdAt: value.created_at || null,
    updatedAt: value.updated_at || null,
  };
}

export async function normalizeProject(value, { includeSnapshot = false, providerPolicy = null } = {}) {
  if (!value) return null;
  // 与 normalizeLesson 同一口径：发布快照带齐画布三键时，不再回查实时能力/素材/框体表。
  const lessonSnapshot = parseJson(value.lesson_published_content, null);
  const snapshotCoversCanvas = Boolean(lessonSnapshot
    && Array.isArray(lessonSnapshot.capabilities)
    && Array.isArray(lessonSnapshot.materialGroups)
    && Array.isArray(lessonSnapshot.generationBoxes));
  const result = {
    id: value.id,
    studentId: value.student_id,
    orgId: value.org_id || null,
    classId: value.class_id || null,
    // 2026-09-13（批次 B）：项目归属的「课堂」（班级退场后它就是上下文）
    classSessionId: value.class_session_id || null,
    courseLessonId: value.course_lesson_id || null,
    courseLessonTitle: value.lesson_title || null,
    title: value.title,
    status: value.status,
    latestVersion: Number(value.latest_version || 0),
    lastSavedAt: value.last_saved_at,
    // 「上一次提交成功时的产出指纹」（画布增量提交的判据；没有产出/从没提交过是 ''）
    lastSubmittedOutputSignature: String(value.last_submitted_output_signature || ''),
    createdAt: value.created_at,
    updatedAt: value.updated_at,
    archivedAt: value.archived_at || null,
    deletedAt: value.deleted_at || null,
    className: value.class_name || null,
    seriesId: value.series_id || null,
    seriesTitle: value.series_title || null,
    workId: value.work_id || null,
    workStatus: value.work_status || null,
    workSubmittedAt: value.work_submitted_at || null,
    // 学生画布上画的框体与课堂素材：与生成接口**同一份**（快照有哪档用哪档、缺的回退实时）。
    // ⚠️ 这里以前是 lessonCanvasConfig()（纯实时），于是「画布看得见新框体、点生成说没有」——
    //    查询里必须带上 lesson.published_content（映射成 lesson_published_content），否则等于又退回实时。
    ...await mergedLessonCanvas({ id: value.course_lesson_id, published_content: value.lesson_published_content }, null, { providerPolicy, skipLive: snapshotCoversCanvas }),
  };
  if (includeSnapshot) result.canvasSnapshot = parseJson(value.canvas_snapshot, { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
  return result;
}

/**
 * 画布快照里的**媒体**（图片 / 视频 / 音频）→ 一份统一清单，给"作品读面"用。
 *
 * 用户 2026-09-21 口径：「作品发布后网站显示的是画布内容，应该显示的是图片/视频/音频等等，而不是画布」——
 * 作品页要展示**做出来的东西**，画布只是过程。提取规则与 org 端现有的那条**同源**：只认
 * `previewUrl / assetUrl / referenceUrl` 三个字段（别扫整份快照 —— 扫宽了会把任意字段里的字串当素材）。
 * `modality` 按节点类型给（animation 也是视频），`fileId` 留给我们自己的下载口（要转 data: 才显示得出）。
 */
export function canvasMediaFrom(canvasSnapshot) {
  const nodes = Array.isArray(canvasSnapshot?.nodes) ? canvasSnapshot.nodes : [];
  const out = [];
  const seen = new Set();
  for (const node of nodes) {
    const data = node?.data || {};
    const url = String(data.assetUrl || data.previewUrl || data.referenceUrl || '').trim();
    const type = String(node?.type || '').toLowerCase();
    if (!url) {
      // 2026-10-31（老师报「有些作品没有」）：画布里的 AI 文字产出只有 generatedText、没有 assetUrl，
      // 过去在作品读面完全消失（9 张图都在，唯独文字那件没了）。只认**生成结果**；
      // 纯输入提示词（data.text）不算产出，别把学生的问题当成作品展示。
      const text = String(data.generatedText || '').trim();
      if (text) {
        const key = `TEXT:${text.slice(0, 80)}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            url: '',
            modality: 'TEXT',
            fileId: null,
            caption: String(data.title || 'AI 文字').trim() || null,
            text,
          });
        }
      }
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    const modality = type === 'video' || type === 'animation' ? 'VIDEO' : (type === 'audio' || type === 'music') ? 'AUDIO' : 'IMAGE';
    out.push({
      url,
      modality,
      fileId: url.match(/^\/api\/student\/file-assets\/([\w-]+)\/download(?:\?.*)?$/)?.[1] || null,
      caption: String(data.caption || data.title || '').trim() || null,
    });
  }
  return out;
}

/**
 * 作品封面：**自动**从画布快照里挑一张真图当封面（2026-09-27 用户口径）。
 *
 * 用户原话：「课堂作品页面和我的作品应该自动会有实际的封面，而不是这种填充的。」
 * 病根：works 表没有封面列，站内作品只能由前端按类型**画一张渐变插图**占位 —— 一屏作品
 * 全是同款填充图，看不出是哪件作品。画布作品其实**自己就带图**（快照里的生成产物）。
 *
 * 规则（保守、不猜）：
 *   · 只认快照里真的出现过的素材（复用 `canvasMediaFrom` 那三个字段，与作品页的媒体清单同源）；
 *   · **优先 IMAGE**，一张图都没有才退到 VIDEO（视频首帧当封面也说得过去）；
 *   · 必须是**我们自己的下载口**（有 fileId）—— 上游临时外链会过期，拿它当封面以后就是破图；
 *   · 一个都没有 → null，前端继续用那张自动插图（VibeCoding 作品、纯文字画布就是这种）。
 *
 * `urlFor(fileId)` 由调用方给：三个端各有自己的同源代理地址（公开口 / 学生口 / 平台口）。
 */
export function workCoverFromSnapshot(canvasSnapshot, urlFor) {
  const media = canvasMediaFrom(canvasSnapshot);
  const pick = media.find((item) => item.modality === 'IMAGE' && item.fileId)
    || media.find((item) => item.modality === 'VIDEO' && item.fileId);
  if (!pick) return null;
  const url = urlFor ? urlFor(pick.fileId) : null;
  return url || null;
}

/**
 * 「展示授权」的唯一判定（2026-11-03 用户口径：学生作品不存在版权）。
 *
 *   · 学生手动提交时确认过 → `copyright_confirmed_at` 非空；
 *   · 课堂结束由系统自动提交 → `auto_submitted=1`，**视为已同意展示**
 *     （客户端自动补交固定带 `copyrightConfirmed: false`，不会伪造确认）。
 *
 * 平台发布到广场、公开列表/详情、学生端公开开关都只认这一条，别再各自写一遍。
 */
export function displayAuthorized(value) {
  return Boolean(value?.copyright_confirmed_at) || Number(value?.auto_submitted || 0) === 1;
}

export async function normalizeWork(value, { includeSnapshot = false } = {}) {
  if (!value) return null;
  const result = {
    id: value.id,
    // ⭐ 2026-10-18：`works` 表就是**画布作品**，这里显式给 `source`。
    //    作品预览弹窗（ClassroomWork）用 `source + id` 拼详情地址 `/org/works/<source>/<id>`；
    //    不给的话前端拿到 undefined，请求变成 `org/works/undefined/<id>` → 404「接口不存在」
    //    （p189 抓到的就是这个：弹窗能开、内容区报接口不存在）。
    source: 'CANVAS',
    projectId: value.project_id,
    studentId: value.student_id,
    studentName: value.student_name || null,
    orgId: value.org_id || null,
    classId: value.class_id || null,
    className: value.class_name || null,
    courseLessonId: value.course_lesson_id || null,
    courseLessonTitle: value.lesson_title || null,
    title: value.title,
    description: value.description || '',
    status: value.status,
    teacherComment: value.teacher_comment || null,
    // 2026-09-13（C2）：下架原因读**独立列** unpublish_reason。
    // ⚠️ 兜底读 teacher_comment 只为**历史行**：C2 之前下架把原因塞在 teacher_comment 里，
    //    那些行没法可靠地跟「审核不通过」区分开（没有 published_at 这类痕迹），所以保留原状、读取时兜底，
    //    界面话术仍然正确。新写入一律走 unpublish_reason。
    unpublishReason: value.unpublish_reason || value.teacher_comment || null,
    unpublishedAt: value.unpublished_at || null,
    reviewedBy: value.reviewed_by || null,
    reviewerName: value.reviewer_name || null,
    submittedAt: value.submitted_at,
    reviewedAt: value.reviewed_at || null,
    copyrightConfirmedAt: value.copyright_confirmed_at || null,
    copyrightConfirmedBy: value.copyright_confirmed_by || null,
    // 课堂结束由系统自动提交（2026-11-03）：视为已同意展示，管理端据此放开「发布到广场」。
    autoSubmitted: Number(value.auto_submitted || 0) === 1,
    featured: Boolean(value.featured_at),
    featuredAt: value.featured_at || null,
    featuredBy: value.featured_by || null,
    featuredReason: value.featured_reason || null,
    // 是否已由平台发布到「学生作品广场」
    plazaPublished: Number(value.is_public || 0) === 1,
    shareToken: value.share_token || null,
  };
  if (includeSnapshot) {
    result.canvasSnapshot = parseJson(value.canvas_snapshot, { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
    // 作品**做出来的东西**（图片 / 视频 / 音频 / 生成的文字）：作品的读面要展示这些，
    // 而不是一张"画布截图"（用户 2026-09-21：「作品发布后网站显示的是画布内容，应该显示的是
    // 图片/视频/音频等等，而不是画布」）。来源就是这次创作产出的 media_assets（按时间顺序）。
    result.assets = (await arows(
      `SELECT id, modality, label, asset_url, preview_url, mime_type, metadata, created_at
         FROM media_assets WHERE project_id = ? ORDER BY created_at, id`,
      [value.project_id],
    )).map((asset) => {
      const metadata = parseJson(asset.metadata, {}) || {};
      return {
        id: asset.id,
        modality: String(asset.modality || 'IMAGE').toUpperCase(),
        label: asset.label || '',
        url: asset.asset_url || '',
        previewUrl: asset.preview_url || asset.asset_url || '',
        mimeType: asset.mime_type || null,
        text: typeof metadata.text === 'string' ? metadata.text : '',
        createdAt: asset.created_at || null,
      };
    }).filter((asset) => asset.url || asset.text);
  }
  return result;
}

export function normalizeWorkReport(value, { includeReporter = false } = {}) {
  if (!value) return null;
  const result = {
    id: value.id, workId: value.work_id, orgId: value.org_id, category: value.category, details: value.details || '',
    status: value.status, handledBy: value.handled_by || null, handlerName: value.handler_name || null,
    handledAt: value.handled_at || null, resolution: value.resolution || null, actionTaken: value.action_taken || 'NONE',
    createdAt: value.created_at, workTitle: value.work_title || null, workStatus: value.work_status || null,
  };
  if (includeReporter) { result.reporterId = value.reporter_id; result.reporterName = value.reporter_name || null; }
  return result;
}

export async function audit(ctx, action, targetType, targetId, beforeData = null, afterData = null, { orgId } = {}) {
  await aq(`INSERT INTO audit_logs(
    id,org_id,actor_id,actor_role,action,target_type,target_id,request_method,request_path,before_data,after_data,ip,created_at
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
    id('audit'),
    orgId ?? ctx.auth?.user.orgId ?? null,
    ctx.auth?.user.id ?? null,
    ctx.auth?.user.role ?? null,
    action,
    targetType,
    targetId || null,
    ctx.method || null,
    ctx.pathname || null,
    json(beforeData),
    json(afterData),
    ctx.req?.socket?.remoteAddress || null,
    nowIso(),
  ]);
}

/** 按端签这一端的会话 cookie（学生端/官网沿用老名字与 `Path=/`；见上面那段的来龙去脉）。 */
export function setAuthCookie(token, clientType = 'web') {
  const scoped = SCOPED_COOKIE_NAMES[clientType];
  const name = scoped || LEGACY_COOKIE_NAME;
  const path = SCOPED_COOKIE_PATHS[clientType] || '/';
  return name + '=' + encodeURIComponent(token) + '; Path=' + path + '; HttpOnly; SameSite=Lax' + (COOKIE_SECURE ? '; Secure' : '') + '; Max-Age=' + (TOKEN_TTL_DAYS * 86400);
}

/**
 * 退出登录：**三个名字一起清**（谁在哪个端登出的都清干净，不留一个还在用的会话 cookie）。
 * 返回数组 —— 一次响应里要发多条 Set-Cookie（见 index.js 的 setCookie 处理）。
 */
export function clearAuthCookies() {
  const suffix = '; HttpOnly; SameSite=Lax' + (COOKIE_SECURE ? '; Secure' : '') + '; Max-Age=0';
  return [
    `${LEGACY_COOKIE_NAME}=; Path=/${suffix}`,
    `${SCOPED_COOKIE_NAMES.org}=; Path=${SCOPED_COOKIE_PATHS.org}${suffix}`,
    `${SCOPED_COOKIE_NAMES.admin}=; Path=${SCOPED_COOKIE_PATHS.admin}${suffix}`,
  ];
}

export function tokenExpiresAt() {
  return new Date(Date.now() + TOKEN_TTL_DAYS * 86400_000).toISOString();
}

export { db, q, rows, row, count, json, parseJson, jsonText, transaction, aq, arows, arow, aone, acount, atransaction, amap, dialect, isMysql, SQL_MAX, SQL_MIN };
