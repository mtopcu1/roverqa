// Screen identity rules shared by the agent and control (decision M2): content, theme words and plurals stay out.
import { describe, expect, it } from 'vitest';
import {
  areaBucket,
  canonicalText,
  identityKey,
  keyBucket,
  normaliseOverlay,
  normaliseTitle,
  overlaysMatch,
  projectKeyContext,
  sameArea,
  screenName,
  screenNameArea,
} from '../src/index.js';
import type { ScreenDescription } from '../src/model/map.js';

const d = (patch: Partial<ScreenDescription>): ScreenDescription => ({
  app_area: 'Tasks',
  screen_kind: 'list',
  title: 'All tasks (12)',
  nav_selected: 'Tasks',
  overlay: null,
  regions: ['Header', 'Main list'],
  primary_controls: [],
  anomalies: [],
  scrollable: { vertical: false, horizontal: false },
  more_content: { below: false, right: false },
  elements: [],
  counters: [],
  occlusions: [],
  ...patch,
});

const NO_APP = projectKeyContext(null);

describe('screen identity', () => {
  it('normalises volatile title content', () => {
    expect(normaliseTitle('November 2026')).toBe('#');
    expect(normaliseTitle('Chat "hello world" (3)')).toBe('Chat "…" (#)');
  });

  it('keeps ids, quoted titles, separators and generic words out of overlay names', () => {
    expect(normaliseOverlay('Edit WEB-1')).toBe('edit');
    expect(normaliseOverlay('Delete "Launch copy" confirmation')).toBe('delete confirmation');
    expect(normaliseOverlay('New task dialog')).toBe('new task');
    expect(normaliseOverlay('Edit task: Write launch copy')).toBe('edit task');
    expect(normaliseOverlay('#42')).toBe('overlay');
  });

  it('keys the area without theme words or a kind suffix', () => {
    expect(identityKey(d({ app_area: 'Tasks (dark mode)' }), NO_APP).area).toBe('tasks');
    expect(identityKey(d({ app_area: 'Tasks List' }), NO_APP).area).toBe('tasks');
    expect(identityKey(d({ app_area: 'Acme', nav_selected: 'Board' }), projectKeyContext('Acme staging')).area).toBe('board');
  });

  it('builds the project context from the project name', () => {
    expect(projectKeyContext('Acme')).toEqual({ appNames: ['Acme'] });
    expect(projectKeyContext('')).toEqual({ appNames: [] });
    expect(identityKey(d({ app_area: 'Acme', nav_selected: 'Board' }), NO_APP).area).toBe('acme');
  });

  it('compares plurals and synonyms in bucket form', () => {
    expect(areaBucket('Tasks')).toBe(areaBucket('Task'));
    expect(areaBucket('Login')).toBe('sign in');
    expect(overlaysMatch('Create task', 'New task dialog')).toBe(true);
    expect(overlaysMatch(null, 'menu')).toBe(false);
  });

  it('builds the canonical text from the key and the structural fields', () => {
    expect(canonicalText(d({}), identityKey(d({}), NO_APP))).toBe(
      'area: tasks; kind: list; title: all tasks (#); nav: tasks; overlay: none; regions: header, main list',
    );
  });
});

describe('keyBucket: one string per screen, by the map rule', () => {
  const key = (area: string, kind: ScreenDescription['screen_kind'], overlay: string | null = null) => ({ area, kind, overlay });
  it('folds plurals and synonyms of the area', () => {
    expect(keyBucket(key('tasks', 'list'))).toBe(keyBucket(key('task', 'list')));
    expect(keyBucket(key('login', 'form'))).toBe(keyBucket(key('sign in', 'form')));
  });
  it('keeps the kind for pages and drops it under an overlay', () => {
    expect(keyBucket(key('task', 'list'))).not.toBe(keyBucket(key('task', 'detail')));
    expect(keyBucket(key('task', 'list', 'new task'))).toBe(keyBucket(key('task', 'detail', 'create task dialog')));
  });
  it('keeps a page and its overlay apart', () => {
    expect(keyBucket(key('task', 'list'))).not.toBe(keyBucket(key('task', 'list', 'edit')));
  });
});

describe('one area and name rule for the agent and control', () => {
  const key = (area: string, kind: ScreenDescription['screen_kind'], overlay: string | null = null) => ({ area, kind, overlay });
  it('names a screen "Area › Kind [› overlay]" from its key', () => {
    expect(screenName(key('tasks', 'list'))).toBe('Tasks › List');
    expect(screenName(key('tasks', 'list', 'delete task'))).toBe('Tasks › List › delete task');
    expect(screenName(key('sign-up', 'form'))).toBe('Sign-Up › Form');
    expect(screenName(key(' ', 'empty-state'))).toBe('Unknown › Empty State');
  });
  it('the area of a name is its first part', () => {
    expect(screenNameArea('Tasks › List › delete task')).toBe('Tasks');
    expect(screenNameArea(screenName(key('team members', 'detail')))).toBe('Team Members');
    expect(screenNameArea('')).toBe('');
  });
  it('one area: case, plurals and synonym groups fold, other words do not', () => {
    expect(sameArea('Tasks', 'task')).toBe(true);
    expect(sameArea(' Activities ', 'activity')).toBe(true);
    expect(sameArea('Login', 'Sign In')).toBe(true);
    expect(sameArea('Search Results', 'search')).toBe(true);
    expect(sameArea('Tasks', 'Team')).toBe(false);
    expect(sameArea('Status', 'Statu')).toBe(false);
  });
  it('a name built from a key is in the same area as the key', () => {
    for (const area of ['tasks', 'sign in', 'team members', 'activities']) {
      expect(sameArea(screenNameArea(screenName(key(area, 'list'))), area)).toBe(true);
    }
  });
});
