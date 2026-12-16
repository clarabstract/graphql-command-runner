import type { ServiceCheck, ServiceProblem } from './types.ts';

export type Problems = ServiceProblem[];

/** Adds a problem, unless the same check already names the same object for the same reason. `what` is made one line. */
export function report(problems: Problems, check: ServiceCheck, object: string, what: string): void {
  const message = `${object}: ${what}`.replace(/\s+/g, ' ');
  if (problems.some((p) => p.check === check && p.object === object && p.message === message)) return;
  problems.push({ check, object, message });
}
