import { byProposedAsc, compareTasks } from "../shared/tasks.js";
import type { Task, TaskLedger, TaskStatus } from "../shared/types.js";

/** One compact row for the Kindle list. Absent keys stay absent, never null. */
export interface TaskSummaryRow {
  id: string;
  title: string;
  project?: string;
  status: TaskStatus;
  planned?: true;
}

export interface TaskSummary {
  tasks: TaskSummaryRow[];
}

function summaryRow(task: Task): TaskSummaryRow {
  return {
    id: task.id,
    title: task.title,
    ...(typeof task.project === "string" && task.project.length > 0
      ? { project: task.project }
      : {}),
    status: task.status,
    ...(task.status === "planning" ? { planned: true } : {}),
  };
}

/** Every unfinished task as a short row, in the tasks page's own order. */
export function taskSummary(ledger: TaskLedger): TaskSummary {
  const open = ledger.tasks.filter((task) => task.status !== "done");
  const proposed = open.filter((task) => task.status === "proposed").sort(byProposedAsc);
  const rest = open
    .filter((task) => task.status !== "proposed")
    .sort((a, b) => compareTasks(open, a, b));
  return { tasks: [...proposed, ...rest].map(summaryRow) };
}
