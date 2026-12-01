import type { Seed } from '../src/shared/seed.ts';
import { STATUSES } from '../src/shared/types.ts';

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** One row per task, for spreadsheets. */
export function csvFile(d: Seed): string {
  const header = ['Key', 'Title', 'Project', 'Status', 'Priority', 'Assignee', 'Due date', 'Estimate'];
  const rows = d.tasks.map((t) => [
    t.key,
    t.title,
    d.projects.find((p) => p.id === t.projectId)?.name ?? '',
    STATUSES.find((s) => s.id === t.status)?.name ?? t.status,
    t.priority,
    d.members.find((m) => m.id === t.assigneeId)?.name ?? '',
    t.dueDate ?? '',
    t.estimate,
  ]);
  return `${[header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

function reportLines(d: Seed, today: string): string[] {
  const open = d.tasks.filter((t) => t.status !== 'done');
  const lines = [
    `TaskBoard report, ${today}`,
    '',
    `Total tasks: ${d.tasks.length}`,
    `Open: ${open.length}`,
    `Done: ${d.tasks.length - open.length}`,
    '',
    'Tasks by status',
    ...STATUSES.map((s) => `  ${s.name}: ${d.tasks.filter((t) => t.status === s.id).length}`),
    '',
    'Progress by project',
  ];
  for (const p of d.projects) {
    const tasks = d.tasks.filter((t) => t.projectId === p.id);
    const done = tasks.filter((t) => t.status === 'done').length;
    lines.push(`  ${p.name}: ${done}/${tasks.length} done`);
  }
  return lines;
}

/** A one-page PDF with the report numbers, in the built-in Helvetica font. */
export function pdfFile(d: Seed, today: string): string {
  const text = (s: string) => s.replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, '\\$&');
  const content = ['BT', '/F1 11 Tf', '16 TL', '56 800 Td', ...reportLines(d, today).map((l) => `(${text(l)}) '`), 'ET'].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}
