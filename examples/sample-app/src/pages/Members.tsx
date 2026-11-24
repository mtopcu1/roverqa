import { useState } from 'react';
import { api } from '../api.ts';
import { Avatar } from '../components/Avatar.tsx';
import { InviteDialog } from '../components/InviteDialog.tsx';
import { Modal } from '../components/Modal.tsx';
import { useData } from '../data.tsx';
import type { Member } from '../shared/types.ts';
import { useToast } from '../toast.tsx';
import { roleName } from '../util.ts';

export function Members() {
  const { data, removeMember } = useData();
  const toast = useToast();
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<Member | null>(null);
  const canManage = data.me.role === 'owner' || data.me.role === 'admin';

  async function confirmRemove() {
    if (!removing) return;
    try {
      await api.removeMember(removing.id);
      removeMember(removing.id);
      toast(`${removing.name} was removed`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not remove the member.', 'error');
    }
    setRemoving(null);
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Members</h1>
          <p className="muted">{data.members.length} people in this workspace</p>
        </div>
        {canManage && (
          <button type="button" className="btn primary" onClick={() => setInviting(true)}>
            Invite member
          </button>
        )}
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th>Status</th>
              <th>Open tasks</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.members.map((m) => (
              <tr key={m.id}>
                <td>
                  <span className="assignee">
                    <Avatar member={m} />
                    <span>
                      {m.name}
                      {m.title && <small className="muted block">{m.title}</small>}
                    </span>
                  </span>
                </td>
                <td>{m.email}</td>
                <td>{roleName(m.role)}</td>
                <td>
                  <span className={m.status === 'active' ? 'badge status-done' : 'badge status-review'}>
                    {m.status === 'active' ? 'Active' : 'Invited'}
                  </span>
                </td>
                <td>{data.tasks.filter((t) => t.assigneeId === m.id && t.status !== 'done').length}</td>
                <td className="actions">
                  {canManage && m.role !== 'owner' && (
                    <button type="button" className="btn small" onClick={() => setRemoving(m)}>
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {inviting && <InviteDialog onClose={() => setInviting(false)} />}
      {removing && (
        <Modal
          title={`Remove ${removing.name}?`}
          size="small"
          onClose={() => setRemoving(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setRemoving(null)}>
                Cancel
              </button>
              <button type="button" className="btn danger" onClick={confirmRemove}>
                Remove member
              </button>
            </>
          }
        >
          <p>They lose access to all projects. Their tasks become unassigned.</p>
        </Modal>
      )}
    </div>
  );
}
