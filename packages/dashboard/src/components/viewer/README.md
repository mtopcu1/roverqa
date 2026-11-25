# Image viewer

A full-screen, reusable viewer for screenshots. It shows one image or a compare pair per slide and an optional action bar. The caller owns the data: the viewer reports actions and undo and never stores decisions. Used by the finding evidence and by screen reviews ("are these the same screen?").

## How it works

```mermaid
flowchart LR
  C["Caller<br/>slides, index, actions"] --> V["Viewer"]
  V -- "onIndex(i)" --> C
  V -- "onAction(slide, action, i)" --> C
  V -- "onUndo()" --> C
  V -- "onClose()" --> C
```

| Prop | What it does |
|---|---|
| `slides` | `{ key, image }` or `{ key, compare: [a, b] }`, plus an optional `caption`, `meta` and `counter` (default "3 of 12") |
| `index`, `onIndex` | Controlled position |
| `actions` | Action bar buttons: `{ id, label, shortcut?, tone?, swipe? }`. `tone` is `neutral`, `accent`, `info`, `warn` or `danger`. `swipe` is `left`, `right` or `up` |
| `onAction` | Called with the slide, the action and the index, after the card slides out |
| `autoAdvance` | Go to the next slide after an action. Default `true` |
| `onUndo`, `canUndo` | Shows **Undo** (Z). The caller reverts its last decision and sets `index` |
| `transitionMs` | Slide-out time. Default 180; `0` runs actions at once (tests) |

An image is `{ src, alt, label?, width?, height?, download?: { href, name } }`. With `download` set, the image gets a download button.

## Controls

| Input | Effect |
|---|---|
| Action shortcut, button, or swipe in its direction | Runs the action, then auto-advances |
| ← / → or a swipe with no bound action | Previous / next slide |
| Click or Enter on an image, ctrl + wheel, wheel up | Zoom to 100 % at that spot. In compare mode both images zoom |
| Drag or wheel while zoomed | Pan. In compare mode both images pan |
| Space (compare) | Overlay the two images, then flip between them |
| Z | Undo, when the caller passes `onUndo` |
| Esc, X, click on the scrim | Close. Focus goes back to where it was |

While dragging, a hint in the action's tone shows which action a release would run. Tab stays inside the dialog.

## Use it

```tsx
import { Viewer, type ViewerAction, type ViewerSlide } from '../components/viewer/Viewer.js';

const ACTIONS: ViewerAction[] = [
  { id: 'same', label: 'Same screen', shortcut: 's', tone: 'accent', swipe: 'right' },
  { id: 'new', label: 'New screen', shortcut: 'n', tone: 'info', swipe: 'left' },
];

<Viewer
  slides={slides}
  index={index}
  onIndex={setIndex}
  onClose={() => setOpen(false)}
  actions={ACTIONS}
  onAction={(slide, action) => decide(slide.key, action.id)}
  onUndo={undoLast}
  canUndo={history.length > 0}
/>;
```

Check it works (bash, from the repo root):

```bash
pnpm --filter @roverqa/dashboard exec vitest run test/viewer.test.tsx
```

## Troubleshooting

| Error | Fix |
|---|---|
| A key does nothing | Shortcuts are `KeyboardEvent.key` values (`"s"`, `"ArrowUp"`). Esc and Tab are the viewer's, and Z when `onUndo` is set. Space flips compare slides unless an action uses it |
| Arrows run an action instead of navigating | An action is bound to that arrow. Bound keys win |
| The action runs twice | Don't also advance in `onAction` when `autoAdvance` is on |
| Zoom doesn't pan | The image already fits its frame at full size, so there is nothing to pan |
