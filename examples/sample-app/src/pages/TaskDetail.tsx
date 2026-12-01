import { type FormEvent, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ApiRequestError, api } from '../api.ts';
import { Avatar } from '../components/Avatar.tsx';
import { LabelChip } from '../components/LabelChip.tsx';
import { Modal } from '../components/Modal.tsx';
import { PriorityPicker } from '../components/PriorityPicker.tsx';
import { TaskFormDialog } from '../components/TaskFormDialog.tsx';
import { useData } from '../data.tsx';
import type { Task } from '../shared/types.ts';
import { useToast } from '../toast.tsx';
import { estimateHours, formatDate, isOverdue, priorityName, statusName } from '../util.ts';

/** Fixed delay before the History dialog opens: a known slow response for Rover's grace-period tests. */
const HISTORY_DELAY_MS = 2000;

export function TaskDetail({ editing = false }: { editing?: boolean }) {
  const { id = '' } = useParams();
  const { data } = useData();
  const task = data.tasks.find((t) => t.id === id);

  if (!task) {
    return (
      <div className="page">
        <h1>Task not found</h1>
        <p className="muted">It may have been deleted or moved.</p>
        <Link to="/tasks" className="btn">
          Back to tasks
        </Link>
      </div>
    );
  }
  return <TaskView key={task.id} task={task} editing={editing} />;
}

function TaskView({ task, editing }: { task: Task; editing: boolean }) {
  const { data, upsertTask, addComment } = useData();
  const toast = useToast();
  const navigate = useNavigate();
  const [status, setStatus] = useState(task.status);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [comment, setComment] = useState('');
  const [commentError, setCommentError] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const project = data.projects.find((p) => p.id === task.projectId);
  const assignee = data.members.find((m) => m.id === task.assigneeId);

  useEffect(() => setStatus(task.status), [task.status]);

  // Planted for the grace-period tests: the dialog opens HISTORY_DELAY_MS after the click, with no spinner meanwhile.
  function openHistory() {
    window.setTimeout(() => setShowHistory(true), HISTORY_DELAY_MS);
  }

  // Planted for the grace-period tests: Watch never reacts, however often it is clicked.
  function watch() {}

  async function markDone() {
    setStatus('done');
    try {
      const updated = await api.updateTask(task.id, { status });
      upsertTask(updated);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not update the task.', 'error');
    }
  }

  async function remove() {
    try {
      await api.deleteTask(task.id);
      toast(`Deleted ${task.key}`);
      navigate('/tasks');
    } catch (err) {
      setConfirmDelete(false);
      toast(err instanceof Error ? err.message : 'Could not delete the task.', 'error');
    }
  }

  async function assignToMe() {
    if (!project?.memberIds.includes(data.me.id)) return;
    try {
      upsertTask(await api.updateTask(task.id, { assigneeId: data.me.id }));
      toast(`${task.key} is assigned to you`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not assign the task.', 'error');
    }
  }

  async function saveDescription(e: FormEvent) {
    e.preventDefault();
    if (draft === null) return;
    try {
      await api.updateDescription(task.id, draft);
      upsertTask({ ...task, description: draft });
      setDraft(null);
      toast('Description saved');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save the description.', 'error');
    }
  }

  async function postComment(e: FormEvent) {
    e.preventDefault();
    setCommentError(null);
    try {
      const created = await api.addComment(task.id, comment);
      addComment(task.id, created);
      setComment('');
    } catch (err) {
      setCommentError(err instanceof ApiRequestError ? err.message : 'Could not post the comment.');
    }
  }

  return (
    <div className="page task-page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link to="/tasks">Tasks</Link> <span>›</span> <span>{task.key}</span>
      </nav>
      <div className="page-header">
        <h1>{task.title}</h1>
        <div className="toolbar">
          {task.status !== 'done' && (
            <button type="button" className="btn" onClick={markDone}>
              Mark as done
            </button>
          )}
          <button type="button" className="btn" onClick={openHistory}>
            History
          </button>
          <button type="button" className="btn" onClick={watch}>
            Watch
          </button>
          <Link to={`/tasks/${task.id}/edit`} className="btn">
            Edit
          </Link>
          <button type="button" className="btn danger" onClick={() => setConfirmDelete(true)}>
            Delete
          </button>
        </div>
      </div>

      <div className="detail-grid">
        <div className="detail-main">
          <section className="card">
            <div className="section-header">
              <h2>Description</h2>
              {draft === null && (
                <button type="button" className="btn small" onClick={() => setDraft(task.description)}>
                  Edit description
                </button>
              )}
            </div>
            {draft === null ? (
              <p className="description">{task.description || <span className="muted">No description.</span>}</p>
            ) : (
              <form className="description-form" onSubmit={saveDescription}>
                <textarea aria-label="Description" rows={4} value={draft} onChange={(e) => setDraft(e.target.value)} />
                <div className="toolbar">
                  <button type="button" className="btn small" onClick={() => setDraft(null)}>
                    Cancel
                  </button>
                  <button type="submit" className="btn primary small">
                    Save description
                  </button>
                </div>
              </form>
            )}
          </section>
          <section className="card">
            <h2>Comments ({task.commentCount})</h2>
            {task.comments.length === 0 && <p className="muted">No comments yet.</p>}
            <ul className="comments">
              {task.comments.map((c) => {
                const author = data.members.find((m) => m.id === c.authorId);
                return (
                  <li key={c.id} className="comment">
                    <Avatar member={author} />
                    <div>
                      <div className="comment-meta">
                        <strong>{author?.name ?? 'Former member'}</strong> <span className="muted">{formatDate(c.createdAt)}</span>
                      </div>
                      <p className="comment-body">{c.body}</p>
                    </div>
                  </li>
                );
              })}
            </ul>
            <form className="comment-form" onSubmit={postComment}>
              <textarea
                aria-label="Add a comment"
                placeholder="Add a comment…"
                rows={2}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
              />
              {commentError && <small className="field-error">{commentError}</small>}
              <button type="submit" className="btn primary small">
                Comment
              </button>
            </form>
          </section>
        </div>
        <aside className="card detail-side">
          <dl>
            <dt>Status</dt>
            <dd>
              <span className={`badge status-${task.status}`}>{statusName(task.status)}</span>
            </dd>
            <dt>Priority</dt>
            <dd>
              <PriorityPicker
                task={task}
                value={task.priority}
                aria-label={`Priority: ${priorityName(task.priority)}`}
                className={`inline-select priority priority-${task.priority}`}
              />
            </dd>
            <dt>Assignee</dt>
            <dd>
              <span className="assignee">
                <Avatar member={assignee} size={22} /> {assignee?.name ?? 'Unassigned'}
              </span>
              {task.assigneeId !== data.me.id && (
                <button type="button" className="btn link small assign-me" onClick={assignToMe}>
                  Assign to me
                </button>
              )}
            </dd>
            <dt>Project</dt>
            <dd>{project ? <Link to={`/projects/${project.id}`}>{project.name}</Link> : '—'}</dd>
            <dt>Due date</dt>
            <dd className={isOverdue(task, data.today) ? 'overdue' : ''}>{formatDate(task.dueDate)}</dd>
            <dt>Estimate</dt>
            <dd>{estimateHours(task.estimate)} h</dd>
            <dt>Labels</dt>
            <dd className="chips">
              {task.labelIds.length === 0 && <span className="muted">None</span>}
              {task.labelIds.map((lid) => {
                const label = data.labels.find((l) => l.id === lid);
                return label ? <LabelChip key={lid} label={label} /> : null;
              })}
            </dd>
          </dl>
        </aside>
      </div>

      {editing && (
        <TaskFormDialog
          task={task}
          onClose={() => navigate(`/tasks/${task.id}`, { replace: true })}
          onSaved={() => {
            toast('Changes saved');
            navigate(`/tasks/${task.id}`);
          }}
        />
      )}
      {showHistory && (
        <Modal title={`History of ${task.key}`} size="small" onClose={() => setShowHistory(false)}>
          <ul className="history">
            <li>Status: {statusName(task.status)}</li>
            <li>Comments: {task.comments.length}</li>
            {task.comments.at(-1) && <li>Last comment: {formatDate(task.comments.at(-1)!.createdAt)}</li>}
          </ul>
        </Modal>
      )}
      {confirmDelete && (
        <Modal
          title={`Delete ${task.key}?`}
          size="small"
          onClose={() => setConfirmDelete(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setConfirmDelete(false)}>
                Cancel
              </button>
              <button type="button" className="btn danger" onClick={remove}>
                Delete task
              </button>
            </>
          }
        >
          <p>“{task.title}” and its comments will be removed. You can’t undo this.</p>
        </Modal>
      )}
    </div>
  );
}
