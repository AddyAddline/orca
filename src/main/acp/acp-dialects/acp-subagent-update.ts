import type { NativeChatSubagentState } from '../../../shared/native-chat/native-chat-types'

/** Omitted fields leave existing subagent state unchanged. */
export type AcpSubagentUpdate = {
  id: string
  state?: NativeChatSubagentState
  label?: string
  tokens?: number
  /** Spawning provider turn. */
  turn?: string
  result?: string
  /** Why a failed subagent failed. */
  error?: string
  /** A completed subagent's final message, unlike `result` never posted as a reply row. */
  reply?: string
  /** The tool it is running, for agents that report it here instead of relaying the child's calls. */
  tool?: { call: string; name: string; input?: string }
  /** Ambiguous task reports apply only to known subagents. */
  knownOnly?: true
  /** The provider started this subagent again; reopens it after an ending. */
  restart?: true
  /** The subagent that spawned this one; absent for the main agent's. */
  ownerId?: string
}
