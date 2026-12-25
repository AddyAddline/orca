// OMP 19.1 reports its task subagents on the task call: `details.progress` while they run, and
// `details.results` once a blocking call returns. Its ids are unique within a session.
// Background subagents keep reporting on the call after it returned, in updates that no longer
// name the tool, so the task call is known by its details instead. Their replies are not on that
// call: they arrive in the result of the `wait` that collected them.

import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { NativeChatSubagentState } from '../../../shared/native-chat/native-chat-types'
import type { ToolCallUpdate } from '../generated/acp-protocol.generated'
import type { AcpSubagentUpdate } from './acp-subagent-update'

const idSchema = lazyZodSchema(() => z.string().trim().min(1))
const tokenCount = lazyZodSchema(() => z.number().int().nonnegative())
const progressSchema = lazyZodSchema(() =>
  z.looseObject({
    id: idSchema,
    status: z.string(),
    description: z.string().optional(),
    tokens: tokenCount.optional(),
    currentTool: z.string().optional(),
    currentToolArgs: z.string().optional(),
    currentToolStartMs: z.number().optional()
  })
)
const resultSchema = lazyZodSchema(() =>
  z.looseObject({
    id: idSchema,
    description: z.string().optional(),
    exitCode: z.number().int(),
    output: z.string().optional(),
    error: z.string().optional(),
    aborted: z.boolean().optional(),
    tokens: tokenCount.optional()
  })
)
const taskOutputSchema = lazyZodSchema(() =>
  z.looseObject({
    details: z.looseObject({
      projectAgentsDir: z.string().nullable(),
      progress: z.array(z.unknown()).optional(),
      results: z.array(z.unknown()).optional()
    })
  })
)
const waitOutputSchema = lazyZodSchema(() =>
  z.looseObject({
    details: z.looseObject({ op: z.literal('wait'), jobs: z.array(z.unknown()) })
  })
)
const taskJobSchema = lazyZodSchema(() =>
  z.looseObject({
    id: idSchema,
    type: z.literal('task'),
    status: z.string(),
    // Set when the job's id differs from its subagent's.
    agentUrlId: idSchema.optional(),
    resultText: z.string().optional(),
    errorText: z.string().optional()
  })
)

// Map lookups avoid treating __proto__ as a recognized state.
const PROGRESS_STATES: ReadonlyMap<string, NativeChatSubagentState> = new Map([
  ['pending', 'working'],
  ['running', 'working'],
  ['completed', 'completed'],
  ['failed', 'failed'],
  ['aborted', 'stopped']
] satisfies [string, NativeChatSubagentState][])
const JOB_STATES: ReadonlyMap<string, NativeChatSubagentState> = new Map([
  ['completed', 'completed'],
  ['failed', 'failed'],
  ['cancelled', 'stopped']
] satisfies [string, NativeChatSubagentState][])

function described(
  id: string,
  description: string | undefined,
  tokens: number | undefined
): AcpSubagentUpdate {
  // A cancelled run can report zero; keep the running total.
  return { id, label: description?.trim() || id, ...(tokens ? { tokens } : {}) }
}

function progressUpdate(value: unknown): AcpSubagentUpdate[] {
  const progress = progressSchema.safeParse(value)
  if (!progress.success) {
    return []
  }
  const { id, status, description, tokens, currentTool, currentToolArgs } = progress.data
  const state = PROGRESS_STATES.get(status)
  if (!state) {
    return []
  }
  // OMP does not name the call, so its start time tells two calls of one tool apart.
  const tool = currentTool && {
    call: `${currentTool}:${progress.data.currentToolStartMs ?? ''}`,
    name: currentTool,
    ...(currentToolArgs ? { input: currentToolArgs } : {})
  }
  return [{ ...described(id, description, tokens), state, ...(tool ? { tool } : {}) }]
}

function resultUpdate(value: unknown): AcpSubagentUpdate[] {
  const result = resultSchema.safeParse(value)
  if (!result.success) {
    return []
  }
  const { id, description, exitCode, output, error, aborted, tokens } = result.data
  const update = described(id, description, tokens)
  if (aborted) {
    return [{ ...update, state: 'stopped' }]
  }
  const reply = output?.trim()
  if (error || exitCode !== 0) {
    const detail = error?.trim() || reply
    return [{ ...update, state: 'failed', ...(detail ? { error: detail } : {}) }]
  }
  // The task call's own output already shows the reply, so it stays off the timeline.
  return [{ ...update, state: 'completed', ...(reply ? { reply } : {}) }]
}

/** A section of the `<task-result>` OMP wraps a reply in. The reply may quote the closing tag. */
function resultSection(text: string, tag: 'output' | 'preview' | 'error'): string | undefined {
  const open = new RegExp(`<${tag}(?: [^>]*)?>`).exec(text)
  const end = text.lastIndexOf(`</${tag}>`)
  return open && end > open.index
    ? text.slice(open.index + open[0].length, end).trim() || undefined
    : undefined
}

function jobUpdate(value: unknown): AcpSubagentUpdate[] {
  const job = taskJobSchema.safeParse(value).data
  const state = job && JOB_STATES.get(job.status)
  if (!state) {
    return []
  }
  // A failed job carries the same envelope as its error, or a bare message when it never ran.
  const text = job.resultText ?? job.errorText ?? ''
  // A long reply comes as a preview of its start.
  const reply = resultSection(text, 'output') ?? resultSection(text, 'preview')
  const error = resultSection(text, 'error') ?? reply ?? text.trim()
  return [
    {
      id: job.agentUrlId ?? job.id,
      state,
      // Only the task call starts a subagent; a wait can also list one from before a reopen.
      knownOnly: true,
      ...(state === 'completed' && reply ? { reply } : {}),
      ...(state === 'failed' && error ? { error } : {})
    }
  ]
}

export function ompToolSubagents(update: ToolCallUpdate): AcpSubagentUpdate[] {
  const waited = waitOutputSchema.safeParse(update.rawOutput).data?.details
  if (waited) {
    return waited.jobs.flatMap(jobUpdate)
  }
  const details = taskOutputSchema.safeParse(update.rawOutput).data?.details
  if (!details) {
    return []
  }
  // A returned blocking call lists every subagent in `results`; `progress` is then absent.
  return details.results?.length
    ? details.results.flatMap(resultUpdate)
    : (details.progress ?? []).flatMap(progressUpdate)
}
