# Docs style

Every doc in this repo follows these rules. Short version: **scannable, copy-pasteable, illustrated.**

## The rules

| ✅ Do | ❌ Don't |
|---|---|
| Short sections with clear headings | Walls of text |
| One idea per paragraph, 1–3 sentences | Long explanations before the point |
| Tables for comparisons and options | Options buried in prose |
| A diagram when something has more than 2 moving parts | Describing an architecture in words only |
| Numbered steps for anything the reader does | "First do X, then you might want to…" |
| Code blocks for every command, config and file | Commands inline in sentences |
| Plain words, explain jargon once | Assuming the reader knows our internals |

## Structure of a doc

```markdown
# Title

One or two sentences: what this is and who it's for.

## Before you start          ← only if there are prerequisites
## Steps                     ← numbered, one action each
## Check it works            ← one command + what you should see
## Troubleshooting           ← table: error → fix
## Reference                 ← optional: all options in a table
```

## Instructions: copy, paste, change values

Every step is something the reader can paste as-is. Values they must change are `<UPPER_CASE>` placeholders, explained right below the block.

```bash
curl http://<GPU_HOST>:8000/v1/models
```
- `<GPU_HOST>`: name or IP of the machine running the model.

Rules for code blocks:
- One block per step, never more than one task per block.
- Say which shell (`bash`, `powershell`) and where it runs ("on the GPU machine").
- No prompts (`$`, `>`) in blocks, so a paste works directly.
- Show the expected output when it helps the reader confirm success.

## Illustrations

- **Diagrams:** Mermaid (GitHub renders it, and it stays editable as text):

  ```mermaid
  flowchart LR
    Agent -- screenshot --> Vision[Vision model]
    Agent -- step log --> Control
    Control --> Dashboard
  ```
- **Screenshots** for UI steps go in `docs/images/` with a descriptive name. Use test data only.
- Use callouts for warnings: `> [!WARNING]`, `> [!TIP]`, `> [!NOTE]`.

## Length

- A how-to fits on one screen per section. If a section grows past ~30 lines, split it or move details to a **Reference** section.
- Link instead of repeating. One fact lives in one place.
