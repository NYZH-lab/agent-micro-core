import { z } from "zod";

/**
 * Portable, Zod-validated agent definition.
 * Can be authored in TypeScript or loaded from Markdown + YAML frontmatter (`agent.md`).
 */
export const AgentDefSchema = z.object({
  id: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9-_]*$/i, "Agent id must be alphanumeric with hyphens or underscores"),
  name: z.string().min(1),
  description: z.string().min(1),
  version: z.string().default("0.1.0"),
  model: z.string().optional(),
  instructions: z.string().min(1),
  allowedTools: z.array(z.string()).optional(),
  delegates: z.array(z.string()).default([]),
  maxSteps: z.number().int().positive().default(8),
  maxDelegationDepth: z.number().int().nonnegative().default(3),
  tags: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type AgentDefInput = z.input<typeof AgentDefSchema>;
export type AgentDef = z.output<typeof AgentDefSchema>;

/**
 * A2A-compatible discovery card (suitable for `/.well-known/agent-card.json` or MCP listing).
 */
export interface AgentCard {
  id: string;
  name: string;
  description: string;
  version: string;
  capabilities: {
    streaming: boolean;
    humanInTheLoop: boolean;
    delegation: boolean;
  };
  skills: Array<{
    id: string;
    name: string;
    description: string;
  }>;
  tags: string[];
}

export type TaskStatus =
  | "submitted"
  | "working"
  | "input-required"
  | "completed"
  | "failed"
  | "canceled";

export interface PendingApproval {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  reason?: string;
  requestedAt: string;
}

export interface ApprovalDecision {
  approvalId?: string;
  approved: boolean;
  feedback?: string;
  decidedBy?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface TraceEntry {
  timestamp: string;
  kind: "tool-call" | "tool-result" | "delegation" | "approval-requested" | "approval-decided";
  name: string;
  summary?: string;
  data?: Record<string, unknown>;
}

export interface TaskRecord {
  id: string;
  agentId: string;
  threadId: string;
  resourceId?: string;
  parentTaskId?: string;
  depth: number;
  status: TaskStatus;
  input: string;
  output?: string;
  error?: string;
  pendingApprovals: PendingApproval[];
  trace: TraceEntry[];
  usage: TokenUsage;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  taskId?: string;
  createdAt: string;
}

export interface ToolContext {
  taskId: string;
  agentId: string;
  threadId: string;
  resourceId?: string;
  depth: number;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}

export type ApprovalCheck<TInput> =
  | boolean
  | ((args: TInput, ctx: ToolContext) => boolean | string | Promise<boolean | string>);

export interface MicroTool<TInput = Record<string, unknown>, TOutput = unknown> {
  description: string;
  inputSchema: z.ZodType<TInput>;
  /**
   * When truthy (or returning a reason string), execution pauses in `input-required`
   * until `resumeTask(taskId, { approved: true | false })` is called.
   */
  requiresApproval?: ApprovalCheck<TInput>;
  execute: (args: TInput, ctx: ToolContext) => Promise<TOutput> | TOutput;
}

export type ToolMap = Record<string, MicroTool<any, any>>;

/**
 * Helper for defining strongly typed micro-core tools with optional approval gates.
 */
export function defineTool<TInput, TOutput>(
  tool: MicroTool<TInput, TOutput>,
): MicroTool<TInput, TOutput> {
  return tool;
}

export type AgentEvent =
  | { type: "status"; taskId: string; agentId: string; status: TaskStatus; timestamp: string }
  | { type: "text-delta"; taskId: string; agentId: string; delta: string }
  | { type: "tool-call"; taskId: string; agentId: string; toolName: string; args: unknown }
  | { type: "tool-result"; taskId: string; agentId: string; toolName: string; result: unknown }
  | {
      type: "delegation-start";
      taskId: string;
      fromAgentId: string;
      toAgentId: string;
      childTaskId: string;
      input: string;
    }
  | {
      type: "delegation-end";
      taskId: string;
      fromAgentId: string;
      toAgentId: string;
      childTaskId: string;
      status: TaskStatus;
      output?: string;
    }
  | { type: "approval-required"; taskId: string; agentId: string; approval: PendingApproval }
  | { type: "completed"; task: TaskRecord }
  | { type: "failed"; task: TaskRecord; error: string };
