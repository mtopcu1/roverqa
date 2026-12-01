import { type FormEvent, useState } from 'react';
import { NavLink, useParams } from 'react-router';
import { ApiRequestError, api } from '../api.ts';
import { LabelChip } from '../components/LabelChip.tsx';
import { Modal } from '../components/Modal.tsx';
import { useData } from '../data.tsx';
import { DATE_FORMATS, type DateFormat, type Label, type MemberSettings, type Theme } from '../shared/types.ts';
import { useToast } from '../toast.tsx';
import { NotFound } from './NotFound.tsx';

const TABS = [
  { id: 'profile', label: 'Profile' },
  { id: 'labels', label: 'Labels' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'preferences', label: 'Preferences' },
];

export function Settings() {
  const { tab } = useParams();
  if (!TABS.some((t) => t.id === tab)) return <NotFound />;
  return (
    <div className="page">
      <div className="page-header">
        <h1>Settings</h1>
      </div>
      <nav className="tabs" aria-label="Settings">
        {TABS.map((t) => (
          <NavLink key={t.id} to={`/settings/${t.id}`} className={({ isActive }) => (isActive ? 'tab active' : 'tab')}>
            {t.label}
          </NavLink>
        ))}
      </nav>
      {tab === 'profile' && <ProfileSettings />}
      {tab === 'labels' && <LabelSettings />}
      {tab === 'appearance' && <AppearanceSettings />}
      {tab === 'preferences' && <PreferenceSettings />}
    </div>
  );
}

function ProfileSettings() {
  const { data, setMe } = useData();
  const toast = useToast();
  const [form, setForm] = useState({ name: data.me.name, email: data.me.email, title: data.me.title });
  const [errors, setErrors] = useState<Record<string, string>>({});

  async function save(e: FormEvent) {
    e.preventDefault();
    setErrors({});
    try {
      setMe(await api.updateProfile(form));
      toast('Profile saved');
    } catch (err) {
      setErrors(err instanceof ApiRequestError ? err.fields : {});
      toast(err instanceof Error ? err.message : 'Could not save the profile.', 'error');
    }
  }

  return (
    <form className="card form settings-form" onSubmit={save} noValidate>
      <h2>Profile</h2>
      <label className="field">
        <span>Full name</span>
        <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        {errors.name && <small className="field-error">{errors.name}</small>}
      </label>
      <label className="field">
        <span>Email</span>
        <input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        {errors.email && <small className="field-error">{errors.email}</small>}
      </label>
      <label className="field">
        <span>Job title</span>
        <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
      </label>
      <div>
        <button type="submit" className="btn primary">
          Save changes
        </button>
      </div>
    </form>
  );
}

const COLORS = ['#dc2626', '#ea580c', '#ca8a04', '#16a34a', '#0d9488', '#2563eb', '#9333ea', '#db2777', '#64748b'];

function LabelSettings() {
  const { data, addLabel, removeLabel } = useData();
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Label | null>(null);
  const [name, setName] = useState('');
  const [color, setColor] = useState(COLORS[5]!);
  const [errors, setErrors] = useState<Record<string, string>>({});

  function openCreate() {
    setName('');
    setColor(COLORS[5]!);
    setErrors({});
    setCreating(true);
  }

  async function create(e?: FormEvent) {
    e?.preventDefault();
    try {
      const label = await api.createLabel(name, color);
      addLabel(label);
      toast(`Label “${label.name}” created`);
      setCreating(false);
    } catch (err) {
      setErrors(err instanceof ApiRequestError ? err.fields : { name: 'Could not create the label.' });
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    try {
      await api.deleteLabel(deleting.id);
      removeLabel(deleting.id);
      toast(`Label “${deleting.name}” deleted`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not delete the label.', 'error');
    }
    setDeleting(null);
  }

  return (
    <section className="card settings-form">
      <div className="section-header">
        <h2>Labels</h2>
        <button type="button" className="btn primary" onClick={openCreate}>
          New label
        </button>
      </div>
      <ul className="plain-list label-list">
        {data.labels.map((l) => {
          const count = data.tasks.filter((t) => t.labelIds.includes(l.id)).length;
          return (
            <li key={l.id}>
              <LabelChip label={l} />
              <span className="muted">{count === 1 ? '1 task' : `${count} tasks`}</span>
              <button type="button" className="btn small" onClick={() => setDeleting(l)}>
                Delete
              </button>
            </li>
          );
        })}
      </ul>
      {creating && (
        <Modal
          title="New label"
          size="small"
          onClose={() => setCreating(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setCreating(false)}>
                Cancel
              </button>
              <button type="submit" form="new-label-form" className="btn primary">
                Create label
              </button>
            </>
          }
        >
          <form id="new-label-form" className="form" onSubmit={create} noValidate>
            <label className="field">
              <span>Name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Backend" />
              {errors.name && <small className="field-error">{errors.name}</small>}
            </label>
            <fieldset className="field">
              <legend>Color</legend>
              <div className="swatches">
                {COLORS.map((c) => (
                  <label key={c} className="swatch" style={{ background: c }} title={c}>
                    <input type="radio" name="color" value={c} checked={color === c} onChange={() => setColor(c)} aria-label={c} />
                  </label>
                ))}
              </div>
              {errors.color && <small className="field-error">{errors.color}</small>}
            </fieldset>
          </form>
        </Modal>
      )}
      {deleting && (
        <Modal
          title={`Delete label “${deleting.name}”?`}
          size="small"
          onClose={() => setDeleting(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setDeleting(null)}>
                Cancel
              </button>
              <button type="button" className="btn danger" onClick={confirmDelete}>
                Delete label
              </button>
            </>
          }
        >
          <p>The label is removed from every task that uses it.</p>
        </Modal>
      )}
    </section>
  );
}

function AppearanceSettings() {
  const { data, setPreferences } = useData();
  const toast = useToast();
  const prefs = data.preferences;

  async function save(patch: Partial<typeof prefs>) {
    try {
      setPreferences(await api.updatePreferences(patch));
      toast('Appearance updated');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save.', 'error');
    }
  }

  return (
    <section className="card form settings-form">
      <h2>Appearance</h2>
      <fieldset className="field">
        <legend>Theme</legend>
        <div className="radio-row">
          {(['light', 'dark'] as Theme[]).map((t) => (
            <label key={t} className={`theme-option ${prefs.theme === t ? 'selected' : ''}`}>
              <input type="radio" name="theme" value={t} checked={prefs.theme === t} onChange={() => save({ theme: t })} />
              <span className={`theme-preview ${t}`} />
              {t === 'light' ? 'Light' : 'Dark'}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="check">
        <input type="checkbox" checked={prefs.showDoneOnBoard} onChange={(e) => save({ showDoneOnBoard: e.target.checked })} />
        Show the Done column on the board
      </label>
    </section>
  );
}

function PreferenceSettings() {
  const { data, setMe } = useData();
  const toast = useToast();
  const [form, setForm] = useState<MemberSettings>({
    dateFormat: data.me.dateFormat ?? 'dmy',
    weeklySummary: data.me.weeklySummary ?? false,
  });

  async function save(e: FormEvent) {
    e.preventDefault();
    try {
      setMe(await api.updateSettings(form));
      toast('Preferences saved');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save the preferences.', 'error');
    }
  }

  return (
    <form className="card form settings-form" onSubmit={save} noValidate>
      <h2>Preferences</h2>
      <label className="field">
        <span>Date format in lists</span>
        <select value={form.dateFormat} onChange={(e) => setForm({ ...form, dateFormat: e.target.value as DateFormat })}>
          {DATE_FORMATS.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      </label>
      <label className="check">
        <input type="checkbox" checked={form.weeklySummary} onChange={(e) => setForm({ ...form, weeklySummary: e.target.checked })} />
        Email me a weekly summary of my open tasks
      </label>
      <p className="muted">We send you an email to confirm the change.</p>
      <div>
        <button type="submit" className="btn primary">
          Save preferences
        </button>
      </div>
    </form>
  );
}
