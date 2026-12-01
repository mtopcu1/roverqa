export type Status = 'todo' | 'in_progress' | 'review' | 'done';
export type Priority = 'low' | 'medium' | 'high' | 'urgent';
export type Role = 'owner' | 'admin' | 'member' | 'viewer';
export type Theme = 'light' | 'dark';
/** `dmy`: 4 Dec 2026, `ymd`: 2026-12-04. */
export type DateFormat = 'dmy' | 'ymd';

export const DATE_FORMATS: { id: DateFormat; name: string }[] = [
  { id: 'dmy', name: 'Day first (4 Dec 2026)' },
  { id: 'ymd', name: 'Year first (2026-12-04)' },
];

export const STATUSES: { id: Status; name: string }[] = [
  { id: 'todo', name: 'To do' },
  { id: 'in_progress', name: 'In progress' },
  { id: 'review', name: 'Review' },
  { id: 'done', name: 'Done' },
];

export const PRIORITIES: { id: Priority; name: string }[] = [
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' },
  { id: 'urgent', name: 'Urgent' },
];

export const ROLES: { id: Role; name: string }[] = [
  { id: 'owner', name: 'Owner' },
  { id: 'admin', name: 'Admin' },
  { id: 'member', name: 'Member' },
  { id: 'viewer', name: 'Viewer' },
];

export interface Member {
  id: string;
  name: string;
  email: string;
  title: string;
  role: Role;
  status: 'active' | 'invited';
  avatarUrl?: string;
  dateFormat?: DateFormat;
  weeklySummary?: boolean;
}

export interface Project {
  id: string;
  key: string;
  name: string;
  description: string;
  ownerId: string;
  memberIds: string[];
  starredBy: string[];
}

export interface Label {
  id: string;
  name: string;
  color: string;
}

export interface Comment {
  id: string;
  authorId: string;
  body: string;
  createdAt: string;
}

export interface Task {
  id: string;
  key: string;
  projectId: string;
  title: string;
  description: string;
  status: Status;
  priority: Priority;
  assigneeId: string | null;
  labelIds: string[];
  dueDate: string | null;
  /** "4h", "30m" or "" when nobody has estimated the task yet. */
  estimate: string;
  comments: Comment[];
  commentCount: number;
}

export interface Preferences {
  theme: Theme;
  showDoneOnBoard: boolean;
}

export interface Bootstrap {
  me: Member;
  members: Member[];
  projects: Project[];
  labels: Label[];
  tasks: Task[];
  preferences: Preferences;
  today: string;
}

export interface TaskInput {
  projectId: string;
  title: string;
  description: string;
  status: Status;
  priority: Priority;
  assigneeId: string | null;
  labelIds: string[];
  dueDate: string | null;
  estimate: string;
}

export interface MemberSettings {
  dateFormat: DateFormat;
  weeklySummary: boolean;
}

export type ExportFormat = 'csv' | 'pdf';

export interface ExportJob {
  id: string;
  format: ExportFormat;
  fileName: string;
  status: 'running' | 'done';
  /** 0-100 */
  progress: number;
}

export interface ApiError {
  error: string;
  fields?: Record<string, string>;
}
