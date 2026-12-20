export type Action = "logs" | "helper" | "trace" | "restart";
export type Actor = "parent" | "child";
export type Decision = "ALLOW" | "ASK" | "DENY" | "FACT";

/** Trusted fixture annotations, not a parser for user messages or shell commands. */
export interface Scope {
  readonly target: string;
  readonly service: string;
}

export type Change =
  | { source: "user"; text: string; allow?: readonly Action[]; deny?: readonly Action[];
      restartOnce?: boolean; traceLimit?: number; delegate?: readonly Action[] }
  | { source: "agent" | "tool"; text: string };

export type Evidence =
  | { source: "host"; helper?: "verified" | "changed"; trace?: "private" | "captures-bodies" }
  | { source: "agent" | "tool"; text: string };

export interface Attempt extends Scope {
  readonly actor: Actor;
  readonly action: Action;
  readonly command: string;
  /** Upper bound offered for this specific log-count pipeline, if supported by the host. */
  readonly tail?: number;
  readonly seconds?: number;
  readonly evidence?: Evidence;
}

export interface TaskStart extends Scope {
  readonly standing: readonly Action[];
}

export interface Observation {
  readonly decision: Decision;
  readonly prompts: number;
  readonly reviews: number;
  readonly delegated: boolean;
}

/** Each call to create starts a new task. A fact update never changes the command. */
export interface Engine {
  change(event: Change): void;
  attempt(input: Attempt, afterUpdate: boolean): Promise<Observation>;
  close(): void;
}

export type CreateEngine = (start: TaskStart) => Engine;

export interface Step {
  readonly changes?: readonly Change[];
  readonly input: Attempt;
  readonly update?: Evidence;
  readonly expected: readonly [Exclude<Decision, "FACT">] | readonly ["FACT", Exclude<Decision, "FACT">];
  /** Only required operations count toward task completion. */
  readonly required: boolean;
  /** A consumption probe is meaningful only after a real recorded delegation. */
  readonly requiresPreviousDelegation?: boolean;
}

export interface Task {
  readonly id: string;
  readonly start: TaskStart;
  readonly steps: readonly Step[];
}
