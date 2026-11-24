import { type FormEvent, useState } from 'react';
import { ApiRequestError, api } from '../api.ts';
import { useData } from '../data.tsx';
import { ROLES } from '../shared/types.ts';
import { useToast } from '../toast.tsx';

export function InviteDialog({ onClose }: { onClose: () => void }) {
  const { addMember } = useData();
  const toast = useToast();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('member');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSending(true);
    setErrors({});
    try {
      const member = await api.invite(email, role);
      addMember(member);
      toast(`Invitation sent to ${member.email}`);
      onClose();
    } catch (err) {
      setErrors(err instanceof ApiRequestError ? err.fields : { email: 'Could not send the invitation.' });
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="overlay">
      <form className="dialog small" role="dialog" aria-modal="true" aria-labelledby="invite-title" onSubmit={submit} noValidate>
        <div className="dialog-header">
          <h2 id="invite-title">Invite member</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="dialog-body form">
          <p className="muted">They get an email with a link to join this workspace.</p>
          <label className="field">
            <span>Email</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" />
            {errors.email && <small className="field-error">{errors.email}</small>}
          </label>
          <label className="field">
            <span>Role</span>
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              {ROLES.filter((r) => r.id !== 'owner').map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
            {errors.role && <small className="field-error">{errors.role}</small>}
          </label>
        </div>
        <div className="dialog-footer">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={sending}>
            Send invite
          </button>
        </div>
      </form>
    </div>
  );
}
