// API 请求封装与客户端诊断日志
import { state, APP_VERSION } from './state.js';

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

let unauthorizedHandler = () => {};

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn;
}

export async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { ...options, headers });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 401) {
    unauthorizedHandler();
    throw new ApiError('未授权', 401);
  }
  if (!res.ok || (data && data.ok === false)) {
    throw new ApiError((data && data.error) || `请求失败（HTTP ${res.status}）`, res.status);
  }
  return data;
}

export function reportClientLog(event, detail) {
  try {
    if (!state.token) return;
    fetch('/api/client-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telepi-Token': state.token },
      body: JSON.stringify({ event, detail: { ...detail, version: APP_VERSION } }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* ignore */
  }
}
