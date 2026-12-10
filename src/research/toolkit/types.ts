export type ResearchStopReason = 'balance' | 'task_budget' | 'caps' | 'quick_limit';

/** Thrown when research must stop. The message is plain English and is shown to the owner as written. */
export class ResearchStopped extends Error {
  constructor(public reason: ResearchStopReason, message: string) {
    super(message);
    this.name = 'ResearchStopped';
  }
}
