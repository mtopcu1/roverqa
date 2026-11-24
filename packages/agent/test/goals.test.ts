// Single-goal acts (spec §22): one interaction plus its immediate follow-up; chains of goals are rejected.
import { describe, expect, it } from 'vitest';
import { checkSingleGoal } from '../src/explore/goals.js';

describe('multi-goal rejection', () => {
  it.each([
    'click Settings',
    'Click the "Open" link in the first task row',
    "type 'launch' into the search box and press Enter",
    'Fill the Title field with "Buy milk" and click Save',
    'open the Status dropdown and choose Done',
    'type "then and also" into Title',
    'Clear the Title field and press Enter',
    'Press Escape',
    'Double-click the Save button',
    'Check the "Remember me" box',
    'Type "what is this?" into the Title field',
    'Select "Is blocked" in the Status filter',
  ])('accepts: %s', (instruction) => {
    expect(checkSingleGoal(instruction)).toMatchObject({ ok: true, hint: null });
  });

  it.each([
    'click Settings, then click Appearance and switch to dark mode',
    'Open the task, edit the title and go back to the list',
    'go to Members then invite a new member',
    'click Projects; open the first project',
    '1. open Settings 2. click Labels',
    'Navigate to Reports and then open Tasks',
    "type 'x' into Title, click Save, then open the new task",
  ])('rejects: %s', (instruction) => {
    const r = checkSingleGoal(instruction);
    expect(r.ok).toBe(false);
    expect(r.hint).toMatch(/ONE interaction/);
    expect(r.hint).toMatch(/Start with: "/);
  });
});

describe('question-style rejection', () => {
  it.each([
    'Count how many tasks are in the Done column and tell me',
    'How many rows does the table show?',
    'What is the title of the dialog',
    'Is the Save button disabled?',
    'Describe the empty state of the board',
    'Open the Labels menu and tell me which labels exist',
    'Check whether the counter matches the number of rows',
    'Look at the footer and report the total',
  ])('rejects: %s', (instruction) => {
    const r = checkSingleGoal(instruction);
    expect(r.ok).toBe(false);
    expect(r.hint).toMatch(/look\(\)/);
  });
});
