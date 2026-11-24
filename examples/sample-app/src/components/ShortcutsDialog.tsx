import { Modal } from './Modal.tsx';

const SHORTCUTS: [key: string, action: string][] = [
  ['?', 'Show keyboard shortcuts'],
  ['/', 'Focus the search box'],
  ['b', 'Go to the board'],
  ['t', 'Go to tasks'],
  ['Esc', 'Close a dialog'],
];

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal title="Keyboard shortcuts" onClose={onClose} size="small">
      <table className="shortcuts">
        <tbody>
          {SHORTCUTS.map(([key, action]) => (
            <tr key={key}>
              <td>
                <kbd>{key}</kbd>
              </td>
              <td>{action}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  );
}
