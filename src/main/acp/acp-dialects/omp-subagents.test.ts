import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AgentChildWorkEvidence } from '../../../shared/agent-status/child-work/agent-status-child-work-evidence'
import { AcpTimelineTranslator } from '../timeline/acp-timeline-translator'
import { OMP_ACP_DIALECT } from './omp-dialect'
import { ompToolSubagents } from './omp-subagents'

const frameSchema = z.looseObject({
  direction: z.enum(['in', 'out']),
  message: z.looseObject({
    id: z.number().optional(),
    method: z.string().optional(),
    params: z.unknown().optional(),
    result: z.unknown().optional()
  })
})

// Recorded from `omp acp`: one task call running its subagents.
function replayEvidence(fixture: string): AgentChildWorkEvidence[] {
  const frames = readFileSync(join(import.meta.dirname, '../fixtures', fixture), 'utf8')
    .trim()
    .split('\n')
    .map((line) => frameSchema.parse(JSON.parse(line)))
  const lane = new AcpTimelineTranslator({ sessionId: 'session-1', dialect: OMP_ACP_DIALECT })
  const evidence: AgentChildWorkEvidence[] = []
  frames.forEach(({ direction, message }, at) => {
    if (direction === 'out' && message.method === 'session/prompt') {
      lane.openPrompt(`send-${message.id}`, at)
    } else if (direction === 'in' && message.method === 'session/update') {
      lane.notification('session/update', message.params, at)
    } else if (direction === 'in' && message.result !== undefined) {
      // Both recordings' prompts end normally.
      lane.promptResult(`send-${message.id}`, { stopReason: 'end_turn' }, at)
    }
    evidence.push(...lane.subagents.drainEvidence())
  })
  return evidence
}

// Each subagent's last word: its final live description or its ending. As the host does, a later
// ending adds to the first.
function replay(fixture: string): string[] {
  const last = new Map<string, string>()
  const endings = new Map<string, { totalTokens?: number; lastMessage?: string }>()
  for (const edge of replayEvidence(fixture)) {
    if (edge.type === 'live') {
      const tokens = edge.child.totalTokens === undefined ? '' : ` ${edge.child.totalTokens}`
      last.set(edge.child.handle.id, `working ${edge.child.description}${tokens}`)
    } else if (edge.type === 'ended') {
      const { totalTokens, lastMessage } = { ...endings.get(edge.handle.id), ...edge }
      endings.set(edge.handle.id, { totalTokens, lastMessage })
      last.set(edge.handle.id, `${edge.outcome} ${totalTokens} ${lastMessage ?? ''}`.trim())
    }
  }
  return [...last].map(([id, state]) => `${id}: ${state}`)
}

describe('OMP task subagents', () => {
  it('ends each subagent of a blocking task call with its reply and tokens', () => {
    expect(replay('omp-v19-task-subagents.jsonl')).toEqual([
      'Count: succeeded 13008 1',
      'Ping: succeeded 11244 PONG',
      'Refuse: succeeded 11393 Status: aborted\nError: refused on purpose'
    ])
  })

  it('ends background subagents with the tokens of their call and the reply of their wait', () => {
    expect(replay('omp-v19-task-subagents-async.jsonl')).toEqual([
      'Ping: succeeded 6745 PONG',
      'Count: succeeded 7636 1'
    ])
  })

  // OMP 19.8.14: the subagent ends on the task call, and its reply follows in the wait's result.
  it('shows what a background subagent runs, once per call, and takes its reply from the wait', () => {
    const evidence = replayEvidence('omp-v19-8-task-subagent-wait.jsonl')
    expect(
      evidence.flatMap((edge) =>
        edge.type === 'operation'
          ? [[edge.childId, edge.operation?.toolName, edge.operation?.input]]
          : []
      )
    ).toEqual([['Sleeper', 'bash', 'sleep 25; echo slept']])
    expect(evidence.at(-1)).toMatchObject({
      type: 'ended',
      handle: { id: 'Sleeper' },
      outcome: 'succeeded',
      lastMessage: 'SUBAGENT-DONE'
    })
  })

  it('reads each settled task job of a wait, and nothing from its other jobs', () => {
    const jobs = [
      {
        id: 'Quoter',
        type: 'task',
        status: 'completed',
        resultText:
          '<task-result id="Quoter">\n<output>\nClose it with </output> first.\n</output>\n</task-result>'
      },
      {
        id: 'Long-2',
        agentUrlId: 'Long',
        type: 'task',
        status: 'completed',
        resultText: '<preview full-output="agent://Long">\nThe start\n</preview>'
      },
      {
        id: 'Broken',
        type: 'task',
        status: 'failed',
        errorText:
          '<task-result id="Broken">\n<error>No API key</error>\n<output>\nhalf\n</output>\n</task-result>'
      },
      { id: 'Unstarted', type: 'task', status: 'failed', errorText: 'Aborted before execution' },
      { id: 'Cut', type: 'task', status: 'cancelled' },
      { id: 'Busy', type: 'task', status: 'running' },
      { id: 'shell-1', type: 'bash', status: 'completed', resultText: 'built' }
    ]
    expect(
      ompToolSubagents({ toolCallId: 'wait-1', rawOutput: { details: { op: 'wait', jobs } } })
    ).toEqual([
      {
        id: 'Quoter',
        state: 'completed',
        knownOnly: true,
        reply: 'Close it with </output> first.'
      },
      { id: 'Long', state: 'completed', knownOnly: true, reply: 'The start' },
      { id: 'Broken', state: 'failed', knownOnly: true, error: 'No API key' },
      { id: 'Unstarted', state: 'failed', knownOnly: true, error: 'Aborted before execution' },
      { id: 'Cut', state: 'stopped', knownOnly: true }
    ])
  })
})
