const BASE_URL = '/api';

export async function apiFetch(endpoint, options = {}) {
  const url = endpoint.startsWith('http') ? endpoint : `${BASE_URL}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;
  const token = localStorage.getItem('potentpolicy_token');

  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };

  const maxProxyRetries = endpoint.startsWith('/auth/') || !options.method || options.method === 'GET' ? 2 : 0;

  for (let attempt = 0; attempt <= maxProxyRetries; attempt += 1) {
    try {
      const res = await fetch(url, {
        ...options,
        headers,
      });

      const data = await res.json().catch(() => ({}));
      const isColdProxyError =
        !res.ok &&
        [500, 502, 503, 504].includes(res.status) &&
        !data.error &&
        !data.message;

      if (isColdProxyError && attempt < maxProxyRetries) {
        await new Promise(resolve => setTimeout(resolve, 750 * (attempt + 1)));
        continue;
      }

      if (res.status === 401) {
        // Do not redirect if it's the participate endpoint or login attempt itself
        if (!endpoint.includes('/auth/login') && !endpoint.includes('/participate')) {
          localStorage.removeItem('potentpolicy_token');
          localStorage.removeItem('potentpolicy_user');
          if (window.location.pathname.startsWith('/dashboard')) {
            window.location.href = '/login?expired=1';
          }
        }
      }

      if (!res.ok) {
        const fallbackMsg = isColdProxyError
          ? 'Server is starting up or unreachable. Please wait a moment and try again.'
          : `Request failed with status ${res.status}`;
        const err = new Error(data.error || data.message || fallbackMsg);
        err.status = res.status;
        err.data = data;
        throw err;
      }

      return data;
    } catch (err) {
      if (attempt < maxProxyRetries && err?.name === 'TypeError') {
        await new Promise(resolve => setTimeout(resolve, 750 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

export const api = {
  get: (endpoint, options) => apiFetch(endpoint, { method: 'GET', ...options }),
  post: (endpoint, body, options) => apiFetch(endpoint, { method: 'POST', body: JSON.stringify(body), ...options }),
  put: (endpoint, body, options) => apiFetch(endpoint, { method: 'PUT', body: JSON.stringify(body), ...options }),
  patch: (endpoint, body, options) => apiFetch(endpoint, { method: 'PATCH', body: JSON.stringify(body), ...options }),
  del: (endpoint, bodyOrOptions, options) => {
    if (bodyOrOptions && !bodyOrOptions.headers && !bodyOrOptions.method) {
      return apiFetch(endpoint, { method: 'DELETE', body: JSON.stringify(bodyOrOptions), ...options });
    }
    return apiFetch(endpoint, { method: 'DELETE', ...bodyOrOptions });
  },
  delete: (endpoint, bodyOrOptions, options) => {
    if (bodyOrOptions && !bodyOrOptions.headers && !bodyOrOptions.method) {
      return apiFetch(endpoint, { method: 'DELETE', body: JSON.stringify(bodyOrOptions), ...options });
    }
    return apiFetch(endpoint, { method: 'DELETE', ...bodyOrOptions });
  },
};

export default api;
