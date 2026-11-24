import type { Bootstrap, Comment, Label, Member, Preferences, Task, TaskInput } from './shared/types.ts';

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

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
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
  deleteTask: (id: string) => request<{ ok: true }>('DELETE', `/api/tasks/${id}`),
  addComment: (taskId: string, body: string) => request<Comment>('POST', `/api/tasks/${taskId}/comments`, { body }),
  invite: (email: string, role: string) => request<Member>('POST', '/api/members', { email, role }),
  removeMember: (id: string) => request<{ ok: true }>('DELETE', `/api/members/${id}`),
  createLabel: (name: string, color: string) => request<Label>('POST', '/api/labels', { name, color }),
  deleteLabel: (id: string) => request<{ ok: true }>('DELETE', `/api/labels/${id}`),
  updateProfile: (input: { name: string; email: string; title: string }) => request<Member>('PUT', '/api/me', input),
  updatePreferences: (input: Partial<Preferences>) => request<Preferences>('PUT', '/api/me/preferences', input),
};
