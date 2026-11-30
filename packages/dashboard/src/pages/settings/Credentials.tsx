// Test credentials of a project (Settings › Target app and the setup wizard): names agents reference as {{cred:name}},
// with write-only values.
import { useState } from 'react';
import { Card, ErrorNote } from '../../components/ui.js';
import { useM, useQ } from '../../data/hooks.js';

export function Credentials({ projectId }: { projectId: string }) {
  const list = useQ('listCredentials', { params: { project_id: projectId } });
  const put = useM('putCredential');
  const del = useM('deleteCredential');
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  return (
    <Card title="Test credentials" right={<span className="meta">referenced as {'{{cred:name}}'} · values are write-only</span>}>
      <table className="table">
        <tbody>
          {(list.data ?? []).map((c) => (
            <tr key={c.name}>
              <td className="mono">{c.name}</td>
              <td className="secondary">{c.description}</td>
              <td>{c.mask_in_screenshots ? 'masked in screenshots' : 'visible'}</td>
              <td style={{ textAlign: 'right' }}>
                <button type="button" className="btn sm" onClick={() => del.mutate({ params: { project_id: projectId, name: c.name } })}>
                  Delete
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row" style={{ marginTop: 12 }}>
        <input className="input mono" placeholder="name, e.g. admin.password" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="input" type="password" placeholder="value" value={value} onChange={(e) => setValue(e.target.value)} />
        <button
          type="button"
          className="btn"
          disabled={!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(name) || !value || put.isPending}
          onClick={() =>
            put.mutate(
              { params: { project_id: projectId, name }, body: { value, description: '', mask_in_screenshots: true } },
              {
                onSuccess: () => {
                  setName('');
                  setValue('');
                },
              },
            )
          }
        >
          + Add credential
        </button>
      </div>
      <div style={{ marginTop: 8 }}>
        <ErrorNote error={put.error ?? del.error ?? list.error} />
      </div>
    </Card>
  );
}
