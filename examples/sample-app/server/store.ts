import { createSeed, type Seed, TODAY } from '../src/shared/seed.ts';
import {
  type Bootstrap,
  type Comment,
  DATE_FORMATS,
  type ExportFormat,
  type ExportJob,
  type Label,
  type Member,
  type MemberSettings,
  PRIORITIES,
  type Preferences,
  type Project,
  ROLES,
  STATUSES,
  type Task,
  type TaskInput,
} from '../src/shared/types.ts';
import { csvFile, pdfFile } from './exports.ts';

export class HttpError extends Error {
  status: number;
  fields: Record<string, string> | undefined;
  constructor(status: number, message: string, fields?: Record<string, string>) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const ESTIMATE_RE = /^\d+(\.\d+)?[hm]$/;

/** Tasks with this label are kept for the audit trail. */
const COMPLIANCE_LABEL = 'l7';

/** How long a PDF report takes to render. CSV files are built right away. */
const PDF_RENDER_MS = 8000;

interface StoredExport {
  id: string;
  format: ExportFormat;
  fileName: string;
  startedAt: number;
  durationMs: number;
  content: string;
}

function titleCase(s: string): string {
  return s
    .split(/[._-]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(' ');
}

/** All app data, in memory. `reset()` puts it back to the seed. */
export class Store {
  data!: Seed;
  sessions = new Map<string, string>();
  /** Deleted tasks, kept so that a delete can be undone. */
  deleted: Task[] = [];
  exports: StoredExport[] = [];
  /** Milliseconds since the epoch; tests replace it to control export progress. */
  clock: () => number = () => Date.now();
  private seq = { task: 0, comment: 0, member: 0, label: 0, token: 0, export: 0 };

  constructor() {
    this.reset();
  }

  reset(): void {
    this.data = createSeed();
    this.sessions.clear();
    this.deleted = [];
    this.exports = [];
    this.seq = {
      task: this.data.tasks.length,
      comment: this.data.tasks.reduce((n, t) => n + t.comments.length, 0),
      member: this.data.members.length,
      label: this.data.labels.length,
      token: 0,
      export: 0,
    };
  }

  // ── auth ────────────────────────────────────────────────

  login(email: unknown, password: unknown): { token: string; me: Member } {
    const member = this.data.members.find((m) => m.email.toLowerCase() === String(email ?? '').toLowerCase());
    if (member?.status !== 'active' || this.data.passwords[member.id] !== password) {
      throw new HttpError(401, 'Email or password is incorrect.');
    }
    this.seq.token += 1;
    const token = `tok-${this.seq.token}-${member.id}-${Date.now().toString(36)}`;
    this.sessions.set(token, member.id);
    return { token, me: member };
  }

  logout(token: string): void {
    this.sessions.delete(token);
  }

  memberForToken(token: string | undefined): Member {
    const id = token ? this.sessions.get(token) : undefined;
    const member = id ? this.data.members.find((m) => m.id === id) : undefined;
    if (!member) throw new HttpError(401, 'Please sign in again.');
    return member;
  }

  bootstrap(me: Member): Bootstrap {
    const d = this.data;
    return {
      me,
      members: d.members,
      projects: d.projects,
      labels: d.labels,
      tasks: d.tasks,
      preferences: d.preferences[me.id] ?? { theme: 'light', showDoneOnBoard: true },
      today: TODAY,
    };
  }

  // ── tasks ───────────────────────────────────────────────

  private task(id: string): Task {
    const task = this.data.tasks.find((t) => t.id === id);
    if (!task) throw new HttpError(404, 'Task not found.');
    return task;
  }

  private validateTask(input: Partial<TaskInput>, partial: boolean): void {
    const fields: Record<string, string> = {};
    const d = this.data;
    if (!partial && !input.title?.trim()) fields.title = 'Title is required.';
    if (input.title && input.title.length > 120) fields.title = 'Keep the title under 120 characters.';
    if ((!partial || input.projectId !== undefined) && !d.projects.some((p) => p.id === input.projectId)) {
      fields.projectId = 'Choose a project.';
    }
    if ((!partial || input.status !== undefined) && !STATUSES.some((s) => s.id === input.status)) fields.status = 'Choose a status.';
    if ((!partial || input.priority !== undefined) && !PRIORITIES.some((p) => p.id === input.priority)) {
      fields.priority = 'Choose a priority.';
    }
    if (input.assigneeId && !d.members.some((m) => m.id === input.assigneeId)) fields.assigneeId = 'Unknown member.';
    if (input.labelIds && !input.labelIds.every((id) => d.labels.some((l) => l.id === id))) fields.labelIds = 'Unknown label.';
    // nosemgrep: regex_dos -- constant, anchored, fixed-width: linear
    if (input.dueDate && !DATE_RE.test(input.dueDate)) fields.dueDate = 'Use the format YYYY-MM-DD.';
    // nosemgrep: regex_dos -- constant, anchored, no nested quantifiers: linear
    if (input.estimate && !ESTIMATE_RE.test(input.estimate)) fields.estimate = 'Use hours or minutes, e.g. 4h or 30m.';
    if (Object.keys(fields).length > 0) throw new HttpError(422, 'Please fix the highlighted fields.', fields);
  }

  createTask(input: TaskInput): Task {
    const body: TaskInput = {
      projectId: input.projectId,
      title: input.title,
      description: input.description ?? '',
      status: input.status ?? 'todo',
      priority: input.priority ?? 'medium',
      assigneeId: input.assigneeId ?? null,
      labelIds: input.labelIds ?? [],
      dueDate: input.dueDate || null,
      estimate: input.estimate ?? '',
    };
    this.validateTask(body, false);
    const project = this.data.projects.find((p) => p.id === body.projectId)!;
    const number = this.data.tasks.filter((t) => t.projectId === project.id).length + 1;
    let key = `${project.key}-${number}`;
    for (let n = number; this.data.tasks.some((t) => t.key === key); n++) key = `${project.key}-${n + 1}`;
    this.seq.task += 1;
    const task: Task = { id: `t${this.seq.task}`, key, ...body, title: body.title.trim(), comments: [], commentCount: 0 };
    this.data.tasks.push(task);
    return task;
  }

  updateTask(id: string, patch: Partial<TaskInput>): Task {
    const task = this.task(id);
    this.validateTask(patch, true);
    const allowed: (keyof TaskInput)[] = [
      'projectId',
      'title',
      'description',
      'status',
      'priority',
      'assigneeId',
      'labelIds',
      'dueDate',
      'estimate',
    ];
    for (const k of allowed) {
      if (patch[k] !== undefined) (task as unknown as Record<string, unknown>)[k] = patch[k];
    }
    if (patch.dueDate === '') task.dueDate = null;
    return task;
  }

  deleteTask(id: string): void {
    const task = this.task(id);
    if (task.labelIds.includes(COMPLIANCE_LABEL)) {
      throw new HttpError(409, 'Tasks with the Compliance label are kept for the audit and cannot be deleted.');
    }
    this.data.tasks = this.data.tasks.filter((t) => t.id !== id);
    this.deleted.push(task);
  }

  /** Puts a deleted task back with its id, key and comments, validated against the current projects and labels. */
  restoreTask(id: string): Task {
    const deleted = this.deleted.find((t) => t.id === id);
    if (!deleted) throw new HttpError(404, 'This task can no longer be restored.');
    const input: Partial<TaskInput> = {
      projectId: deleted.projectId,
      title: deleted.title,
      description: deleted.description,
      status: deleted.status,
      priority: deleted.priority,
      dueDate: deleted.dueDate,
      estimate: deleted.estimate,
    };
    this.validateTask(input, false);
    const task: Task = {
      id: deleted.id,
      key: deleted.key,
      projectId: deleted.projectId,
      title: deleted.title,
      description: deleted.description,
      status: deleted.status,
      priority: deleted.priority,
      assigneeId: input.assigneeId ?? null,
      labelIds: input.labelIds ?? [],
      dueDate: deleted.dueDate,
      estimate: deleted.estimate,
      comments: deleted.comments,
      commentCount: deleted.comments.length,
    };
    this.deleted = this.deleted.filter((t) => t.id !== id);
    this.data.tasks.push(task);
    return task;
  }

  /** Deletes the project's done tasks. Returns the ids of the removed tasks. */
  clearCompleted(projectId: string): string[] {
    this.project(projectId);
    const done = this.data.tasks.filter((t) => t.projectId === projectId && t.status === 'done' && !t.labelIds.includes(COMPLIANCE_LABEL));
    for (const t of done) this.deleteTask(t.id);
    return done.map((t) => t.id);
  }

  addComment(taskId: string, authorId: string, body: unknown): Comment {
    const task = this.task(taskId);
    const text = String(body ?? '').trim();
    if (!text) throw new HttpError(422, 'Write a comment first.', { body: 'Write a comment first.' });
    this.seq.comment += 1;
    const minutes = this.seq.comment;
    const createdAt = `${TODAY}T${String(12 + (Math.floor(minutes / 60) % 12)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}:00.000Z`;
    const comment: Comment = { id: `c${this.seq.comment}`, authorId, body: text, createdAt };
    task.comments.push(comment);
    task.commentCount += 1;
    return comment;
  }

  // ── projects ────────────────────────────────────────────

  private project(id: string): Project {
    const project = this.data.projects.find((p) => p.id === id);
    if (!project) throw new HttpError(404, 'Project not found.');
    return project;
  }

  updateProject(id: string, input: { name?: unknown; description?: unknown }): Project {
    const project = this.project(id);
    const name = String(input.name ?? '').trim();
    const description = String(input.description ?? '').trim();
    const fields: Record<string, string> = {};
    if (!name) fields.name = 'Name is required.';
    else if (name.length > 80) fields.name = 'Keep the name under 80 characters.';
    else if (this.data.projects.some((p) => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) {
      fields.name = 'Another project has this name.';
    }
    if (description.length > 300) fields.description = 'Keep the description under 300 characters.';
    if (Object.keys(fields).length > 0) throw new HttpError(422, 'Please fix the highlighted fields.', fields);
    Object.assign(project, { name, description });
    return project;
  }

  starProject(id: string, me: Member): Project {
    const project = this.project(id);
    project.starredBy.push(me.id);
    return project;
  }

  unstarProject(id: string, me: Member): Project {
    const project = this.project(id);
    project.starredBy = project.starredBy.filter((m) => m !== me.id);
    return project;
  }

  // ── exports ─────────────────────────────────────────────

  private exportJob(id: string): StoredExport {
    const job = this.exports.find((e) => e.id === id);
    if (!job) throw new HttpError(404, 'Export not found.');
    return job;
  }

  private exportView(job: StoredExport): ExportJob {
    const elapsed = this.clock() - job.startedAt;
    const done = elapsed >= job.durationMs;
    return {
      id: job.id,
      format: job.format,
      fileName: job.fileName,
      status: done ? 'done' : 'running',
      progress: done ? 100 : Math.floor((elapsed / job.durationMs) * 100),
    };
  }

  startExport(format: unknown): ExportJob {
    if (format !== 'csv' && format !== 'pdf') throw new HttpError(422, 'Choose CSV or PDF.', { format: 'Choose CSV or PDF.' });
    this.seq.export += 1;
    const d = this.data;
    const job: StoredExport = {
      id: `e${this.seq.export}`,
      format,
      fileName: `taskboard-report-${TODAY}.${format}`,
      startedAt: this.clock(),
      durationMs: format === 'pdf' ? PDF_RENDER_MS : 0,
      content: format === 'pdf' ? pdfFile(d, TODAY) : csvFile(d),
    };
    this.exports.push(job);
    return this.exportView(job);
  }

  exportStatus(id: string): ExportJob {
    return this.exportView(this.exportJob(id));
  }

  exportFile(id: string): { fileName: string; contentType: string; body: string } {
    const job = this.exportJob(id);
    if (this.exportView(job).status !== 'done') throw new HttpError(409, 'The export is not ready yet.');
    return {
      fileName: job.fileName,
      contentType: job.format === 'pdf' ? 'application/pdf' : 'text/csv; charset=utf-8',
      body: job.content,
    };
  }

  // ── members ─────────────────────────────────────────────

  invite(email: unknown, role: unknown): Member {
    const address = String(email ?? '').trim();
    const fields: Record<string, string> = {};
    if (!EMAIL_RE.test(address)) fields.email = 'Enter a valid email address.';
    else if (this.data.members.some((m) => m.email.toLowerCase() === address.toLowerCase())) {
      fields.email = 'This person is already a member.';
    }
    if (!ROLES.some((r) => r.id === role && r.id !== 'owner')) fields.role = 'Choose a role.';
    if (Object.keys(fields).length > 0) throw new HttpError(422, 'Please fix the highlighted fields.', fields);
    this.seq.member += 1;
    const member: Member = {
      id: `m${this.seq.member}`,
      name: titleCase(address.split('@')[0]!),
      email: address,
      title: '',
      role: role as Member['role'],
      status: 'invited',
    };
    this.data.members.push(member);
    return member;
  }

  removeMember(id: string): void {
    const member = this.data.members.find((m) => m.id === id);
    if (!member) throw new HttpError(404, 'Member not found.');
    if (member.role === 'owner') throw new HttpError(409, 'The workspace owner cannot be removed.');
    this.data.members = this.data.members.filter((m) => m.id !== id);
    for (const t of this.data.tasks) if (t.assigneeId === id) t.assigneeId = null;
    for (const p of this.data.projects) p.memberIds = p.memberIds.filter((m) => m !== id);
    for (const [token, memberId] of this.sessions) if (memberId === id) this.sessions.delete(token);
  }

  // ── labels ──────────────────────────────────────────────

  createLabel(name: unknown, color: unknown): Label {
    const text = String(name ?? '').trim();
    const fields: Record<string, string> = {};
    if (!text) fields.name = 'Name is required.';
    else if (text.length > 24) fields.name = 'Keep the name under 24 characters.';
    else if (this.data.labels.some((l) => l.name.toLowerCase() === text.toLowerCase())) fields.name = 'A label with this name exists.';
    if (typeof color !== 'string' || !COLOR_RE.test(color)) fields.color = 'Choose a color.';
    if (Object.keys(fields).length > 0) throw new HttpError(422, 'Please fix the highlighted fields.', fields);
    this.seq.label += 1;
    const label: Label = { id: `l${this.seq.label}`, name: text, color: color as string };
    this.data.labels.push(label);
    return label;
  }

  deleteLabel(id: string): void {
    if (!this.data.labels.some((l) => l.id === id)) throw new HttpError(404, 'Label not found.');
    this.data.labels = this.data.labels.filter((l) => l.id !== id);
    for (const t of this.data.tasks) t.labelIds = t.labelIds.filter((l) => l !== id);
  }

  // ── profile ─────────────────────────────────────────────

  updateProfile(me: Member, input: { name?: unknown; email?: unknown; title?: unknown }): Member {
    const name = String(input.name ?? '').trim();
    const email = String(input.email ?? '').trim();
    const title = String(input.title ?? '').trim();
    const fields: Record<string, string> = {};
    if (!name) fields.name = 'Name is required.';
    if (!EMAIL_RE.test(email)) fields.email = 'Enter a valid email address.';
    else if (this.data.members.some((m) => m.id !== me.id && m.email.toLowerCase() === email.toLowerCase())) {
      fields.email = 'Another member uses this email.';
    }
    if (Object.keys(fields).length > 0) throw new HttpError(422, 'Please fix the highlighted fields.', fields);
    Object.assign(me, { name, email, title });
    return me;
  }

  updateSettings(me: Member, input: Partial<MemberSettings>): Member {
    if (!DATE_FORMATS.some((f) => f.id === input.dateFormat)) {
      throw new HttpError(422, 'Please fix the highlighted fields.', { dateFormat: 'Choose a date format.' });
    }
    me.dateFormat = input.dateFormat;
    me.weeklySummary = input.weeklySummary === true;
    return me;
  }

  updatePreferences(me: Member, input: Partial<Preferences>): Preferences {
    const current = this.data.preferences[me.id] ?? { theme: 'light', showDoneOnBoard: true };
    const next: Preferences = {
      theme: input.theme === 'dark' || input.theme === 'light' ? input.theme : current.theme,
      showDoneOnBoard: typeof input.showDoneOnBoard === 'boolean' ? input.showDoneOnBoard : current.showDoneOnBoard,
    };
    this.data.preferences[me.id] = next;
    return next;
  }
}
