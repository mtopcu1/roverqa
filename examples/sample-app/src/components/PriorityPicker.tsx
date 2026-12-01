import { api } from '../api.ts';
import { useData } from '../data.tsx';
import { PRIORITIES, type Priority, type Task } from '../shared/types.ts';
import { useToast } from '../toast.tsx';

interface Props {
  /** When set, a change is saved to this task right away. */
  task?: Task;
  value: Priority;
  onChange?: (priority: Priority) => void;
  id?: string;
  className?: string;
  'aria-label'?: string;
}

export function PriorityPicker({ task, value, onChange, id, className, 'aria-label': ariaLabel }: Props) {
  const { upsertTask } = useData();
  const toast = useToast();

  async function change(priority: Priority) {
    onChange?.(priority);
    if (!task) return;
    try {
      upsertTask(await api.updateTask(task.id, { priority }));
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not change the priority.', 'error');
    }
  }

  return (
    <select id={id} className={className} aria-label={ariaLabel} value={value} onChange={(e) => change(e.target.value as Priority)}>
      {PRIORITIES.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
}
