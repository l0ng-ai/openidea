export type TargetName = "unity" | "large";

export interface Position {
  line: number;
  character: number;
}

export interface TypingProbe {
  line: number;
  prefix: string;
  suffixes: string[];
  expectedLabel?: string;
}

export interface TargetSpec {
  name: TargetName;
  title: string;
  description: Record<string, unknown>;
  templateDir: string;
  entryFile: string;
  firstCompletion: { position: Position; expectedLabel: string };
  definition: { position: Position; expectedFile: string };
  typing: TypingProbe;
  guid: { docFile: string; position: Position; expectedFile: string };
}

export const METRICS = [
  "firstCompletionMs",
  "solutionReadyMs",
  "completionTypingMs",
  "completionTypingP95Ms",
  "roslynPeakRssMb",
  "roslynSettledRssMb",
  "guidDefinitionFirstMs",
  "guidDefinitionWarmMs",
] as const;

export type MetricName = (typeof METRICS)[number];
export type TrialMetrics = Partial<Record<MetricName, number>>;

export interface TargetTrial {
  phase: "warmup" | "measured";
  index: number;
  status: "ok" | "error";
  metrics: TrialMetrics;
  typingLatenciesMs?: number[];
  guidLatenciesMs?: number[];
  checks?: Record<string, boolean | string>;
  error?: string;
}

export interface MetricSummary {
  median: number;
  min: number;
  max: number;
  spread: number;
}

export interface TargetReport {
  name: TargetName;
  title: string;
  description: Record<string, unknown>;
  metrics: Partial<Record<MetricName, MetricSummary>>;
  samples: Partial<Record<MetricName, number[]>>;
  trials: TargetTrial[];
}

export interface BenchmarkMeta {
  date: string;
  commit: string;
  dirty: boolean;
  runs: number;
  warmup: number;
  settleMs: number;
  machine: {
    os: string;
    cpu: string;
    cores: number;
    memoryGb: number;
  };
  tools: {
    dotnet: string;
    roslyn: string;
    node: string;
    openideaServer: string;
  };
  targets: Array<{
    name: TargetSpec["name"];
    title: string;
    description: Record<string, unknown>;
  }>;
}

export interface BenchmarkReport {
  meta: BenchmarkMeta;
  status: "complete" | "failed";
  targets: TargetReport[];
  errors: string[];
}
