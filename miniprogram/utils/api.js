// Requests to the backend: Bearer token (no cookies in mini programs), event prefix, retries, server clock
const { BASE } = require('./config');
const clock = require('./clock');

const TOKEN_KEY = 'crp.token';
let token = wx.getStorageSync(TOKEN_KEY) || '';
// Capture a fresh context on entry so a late response cannot affect a different visit.
let currentEvent = null;
const GLOBAL_PREFIXES = ['/auth', '/events', '/users', '/system', '/files', '/health'];

class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function setToken(t) {
  token = t || '';
  if (token) wx.setStorageSync(TOKEN_KEY, token); else wx.removeStorageSync(TOKEN_KEY);
}
const hasToken = () => !!token;
function setEventHash(hash, onMembershipRequired) { currentEvent = hash ? { hash, onMembershipRequired } : null; }
const getEventHash = () => currentEvent ? currentEvent.hash : '';

function eventFor(path) {
  if (GLOBAL_PREFIXES.some((p) => path === p || path.startsWith(p + '/') || path.startsWith(p + '?'))) return null;
  if (!currentEvent) throw new ApiError('尚未进入比赛', 0);
  return currentEvent;
}
const apiPath = (path, event = eventFor(path)) => event ? `/api/events/${event.hash}${path}` : '/api' + path;

/** Signed out (expired or revoked token): the app sends the user to sign in again */
let onUnauthorized = null;
function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

/**
 * Headers for every request (also wx.uploadFile / wx.downloadFile, which do not go through api()): the Bearer token, and
 * X-Client so the server runs WeChat's content security check on what the mini program submits
 */
const authHeader = () => Object.assign({ 'X-Client': 'mp' }, token ? { Authorization: `Bearer ${token}` } : {});

function send(method, url, data) {
  return new Promise((resolve, reject) => {
    wx.request({
      url, method, data,
      header: Object.assign({ 'content-type': 'application/json' }, authHeader()),
      success: resolve,
      fail: reject,
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** api('/path', { method, body }): resolves with the JSON body, rejects with an ApiError carrying the server's message */
async function api(path, opts = {}) {
  const method = opts.method || 'GET';
  const retries = opts.retries !== undefined ? opts.retries : method === 'GET' ? 2 : 3;
  const event = eventFor(path);
  const url = BASE + apiPath(path, event);
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (event && event !== currentEvent) throw new ApiError('已退出比赛', 0);
    let res;
    try {
      res = await send(method, url, opts.body);
    } catch (e) {
      // network error: retry
      if (attempt < retries) { await sleep(500 * (attempt + 1)); continue; }
      throw new ApiError('网络连接失败，请检查网络后重试', 0);
    }
    if (event && event !== currentEvent) throw new ApiError('已退出比赛', 0);
    const date = Date.parse((res.header && (res.header.Date || res.header.date)) || '');
    if (!isNaN(date)) clock.correct(date, false);
    if (res.statusCode >= 200 && res.statusCode < 300) return res.data;
    if (res.statusCode === 401 && token) { setToken(''); if (onUnauthorized) onUnauthorized(); }
    if (res.statusCode === 403 && res.data && res.data.code === 'EVENT_MEMBERSHIP_REQUIRED' && event && event.onMembershipRequired) {
      event.onMembershipRequired();
    }
    throw new ApiError((res.data && res.data.error) || `请求失败（${res.statusCode}）`, res.statusCode);
  }
  throw new ApiError('网络连接失败，请检查网络后重试', 0);
}

/** Full URL of an API path (event prefix applied), for wx.uploadFile */
const apiUrl = (path) => BASE + apiPath(path);
/** Full URL of a server path that is already absolute (e.g. an attachment's /api/files/<id>) */
const serverUrl = (path) => BASE + path;

module.exports = { api, ApiError, setToken, hasToken, setEventHash, getEventHash, setUnauthorizedHandler, apiUrl, serverUrl, authHeader };
