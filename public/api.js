// Talks to the plugin and to the server's login status.

const BASE = '/plugins/signalk-engine-hours';
const TIMEOUT_MS = 10000;

export class ApiError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind; // 'offline' | 'denied' | 'missing' | 'invalid' | 'changed' | 'stopped' | 'server'
  }
}

async function request(url, method = 'GET', body = undefined) {
  // AbortSignal.timeout() would be shorter, but older boat tablets lack it.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  let response;
  let text;
  try {
    response = await fetch(url, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: abort.signal,
      ...(body === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
    // Read it all here, so a connection lost halfway counts as offline too.
    text = await response.text();
  } catch {
    throw new ApiError('offline', 'Can’t reach the boat’s server');
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 401 || response.status === 403) {
    throw new ApiError('denied', 'Not allowed with this account');
  }
  if (response.status === 404) {
    throw new ApiError('missing', 'It’s no longer there');
  }
  if (response.status === 400) {
    throw new ApiError('invalid', 'The server didn’t accept that value');
  }
  if (response.status === 409) {
    throw new ApiError('changed', 'It was changed on another device');
  }
  if (response.status === 503) {
    throw new ApiError('stopped', 'Engine hours logging is off');
  }
  if (!response.ok) {
    throw new ApiError('server', 'The server couldn’t save or load the hours');
  }
  try {
    return JSON.parse(text);
  } catch {
    // A disabled plugin can answer with a web page instead of data.
    throw new ApiError('missing', 'Not found');
  }
}

const engineUrl = (path) => `${BASE}/engines/${encodeURIComponent(path)}`;

export const getEngines = () => request(`${BASE}/engines`);
export const getHistory = (path) => request(`${engineUrl(path)}/history`);
// Ending a trip or service interval names it by id, and so does undoing that.
// It works even if the first answer got lost.
export const resetTripHours = (path, tripId) =>
  request(`${engineUrl(path)}/trip/reset`, 'POST', { tripId });
export const undoTripReset = (path, tripId) =>
  request(`${engineUrl(path)}/trip/undo`, 'POST', { tripId });
// Edits name the revision that was on screen, so they can't change a newer one.
const revisionUrl = ({ path, revision }, rest = '') =>
  `${engineUrl(path)}${rest}?revision=${encodeURIComponent(revision)}`;
export const updateEngine = (engine, changes) =>
  request(revisionUrl(engine), 'PATCH', changes);
export const removeEngine = (engine) => request(revisionUrl(engine), 'DELETE');
const serviceUrl = (path, id) => `${engineUrl(path)}/services/${id}`;
export const addService = (engine, service) =>
  request(revisionUrl(engine, '/services'), 'POST', service);
export const updateService = (engine, id, service) =>
  request(revisionUrl(engine, `/services/${id}`), 'PUT', service);
export const removeService = (engine, id) =>
  request(revisionUrl(engine, `/services/${id}`), 'DELETE');
export const restoreService = (engine, id) =>
  request(revisionUrl(engine, `/services/${id}/restore`), 'POST');
export const markServiceDone = (path, id, doneId) =>
  request(`${serviceUrl(path, id)}/done`, 'POST', { doneId });
export const undoServiceDone = (path, id, doneId) =>
  request(`${serviceUrl(path, id)}/undo`, 'POST', { doneId });

// What the signed-in person may do. The server enforces it; the page only uses
// this to avoid offering buttons that would be refused.
export async function getAccess() {
  try {
    const login = await request('/skServer/loginStatus');
    if (!login.authenticationRequired) {
      return { signedIn: true, trip: true, admin: true };
    }
    const signedIn = login.status === 'loggedIn';
    const admin = signedIn && login.userLevel === 'admin';
    return {
      signedIn,
      admin,
      trip: admin || (signedIn && login.userLevel === 'readwrite'),
    };
  } catch {
    // Unknown server: offer everything and let it answer.
    return { signedIn: true, trip: true, admin: true };
  }
}
