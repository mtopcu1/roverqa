import type { Member } from '../shared/types.ts';
import { initials } from '../util.ts';

const COLORS = ['#2563eb', '#9333ea', '#0d9488', '#ea580c', '#db2777', '#4f46e5'];

export function Avatar({ member, size = 28 }: { member: Member | undefined | null; size?: number }) {
  if (!member) {
    return (
      <span className="avatar empty" style={{ width: size, height: size }} title="Unassigned">
        –
      </span>
    );
  }
  const n = Number(member.id.replace(/\D/g, '')) || 0;
  return (
    <span
      className="avatar"
      style={{ width: size, height: size, background: COLORS[n % COLORS.length], fontSize: size * 0.4 }}
      title={member.name}
    >
      {initials(member.name)}
      {member.avatarUrl && <img className="avatar-photo" src={member.avatarUrl} alt={member.name} width={size} height={size} />}
    </span>
  );
}
