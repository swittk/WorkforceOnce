import type { WorkIssue, WorkIssueCode } from './model.js';

/** Presentation grouping only. Each original issue, interval and source ID is retained. */
export interface WorkIssueGroup {
  readonly personId?: string;
  readonly code: WorkIssueCode;
  readonly severity: WorkIssue['severity'];
  readonly issues: readonly WorkIssue[];
}

/** Group repeated reconciliation issues by person, code and severity, in first-seen
 * order. Engagements remain distinguishable within each group's original issues.
 * This helper does not acknowledge, merge away or change the meaning of evidence. */
export function groupWorkIssues(issues: readonly WorkIssue[]): WorkIssueGroup[] {
  type Group = Omit<WorkIssueGroup, 'issues'> & { issues: WorkIssue[] };
  const groups = new Map<string, Group>();
  for (const issue of issues) {
    const key = JSON.stringify([issue.personId, issue.code, issue.severity]);
    let group = groups.get(key);
    if (!group) {
      group = { personId: issue.personId, code: issue.code, severity: issue.severity, issues: [] };
      groups.set(key, group);
    }
    group.issues.push(issue);
  }
  return [...groups.values()];
}
