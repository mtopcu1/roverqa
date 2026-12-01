import type {
  Bootstrap,
  Comment,
  ExportFormat,
  ExportJob,
  Label,
  Member,
  MemberSettings,
  Preferences,
  Project,
  Task,
  TaskInput,
} from './shared/types.ts';

const TOKEN_KEY = 'taskboard.token';

export class ApiRequestError extends Error {
  status: number;
  fields: Record<string, string>;
  constructor(status: number, message: string, fields: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers = authHeaders();
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== '/api/login') {
      setToken(null);
      onUnauthorized();
    }
    throw new ApiRequestError(res.status, data.error ?? `Request failed (${res.status}).`, data.fields);
  }
  return data as T;
}

export const api = {
  login: (email: string, password: string) => request<{ token: string; me: Member }>('POST', '/api/login', { email, password }),
  logout: () => request<{ ok: true }>('POST', '/api/logout'),
  bootstrap: () => request<Bootstrap>('GET', '/api/bootstrap'),
  createTask: (input: TaskInput) => request<Task>('POST', '/api/tasks', input),
  updateTask: (id: string, patch: Partial<TaskInput>) => request<Task>('PATCH', `/api/tasks/${id}`, patch),
  updateDescription: (id: string, body: string) => request<Task>('PATCH', `/api/tasks/${id}`, { body }),
  deleteTask: (id: string) => request<{ ok: true }>('DELETE', `/api/tasks/${id}`),
  restoreTask: (id: string) => request<Task>('POST', `/api/tasks/${id}/restore`),
  addComment: (taskId: string, body: string) => request<Comment>('POST', `/api/tasks/${taskId}/comments`, { body }),
  updateProject: (id: string, input: { name: string; description: string }) => request<Project>('PATCH', `/api/projects/${id}`, input),
  starProject: (id: string) => request<Project>('POST', `/api/projects/${id}/star`),
  unstarProject: (id: string) => request<Project>('DELETE', `/api/projects/${id}/star`),
  clearCompleted: (projectId: string) => request<{ removed: string[] }>('DELETE', `/api/projects/${projectId}/completed`),
  startExport: (format: ExportFormat) => request<ExportJob>('POST', '/api/exports', { format }),
  exportStatus: (id: string) => request<ExportJob>('GET', `/api/exports/${id}`),
  exportFile: async (id: string): Promise<Blob> => {
    const res = await fetch(`/api/exports/${id}/file`, { headers: authHeaders() });
    if (!res.ok) throw new ApiRequestError(res.status, 'Could not download the file.');
    return res.blob();
  },
  invite: (email: string, role: string) => request<Member>('POST', '/api/members', { email, role }),
  removeMember: (id: string) => request<{ ok: true }>('DELETE', `/api/members/${id}`),
  createLabel: (name: string, color: string) => request<Label>('POST', '/api/labels', { name, color }),
  deleteLabel: (id: string) => request<{ ok: true }>('DELETE', `/api/labels/${id}`),
  updateProfile: (input: { name: string; email: string; title: string }) => request<Member>('PUT', '/api/me', input),
  updatePreferences: (input: Partial<Preferences>) => request<Preferences>('PUT', '/api/me/preferences', input),
  updateSettings: (input: MemberSettings) => request<Member>('PUT', '/api/me/settings', input),
};
