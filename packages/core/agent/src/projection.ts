/** Pure fold of a Session's turn and step events. */
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { TurnBoundaryProjection } from './types.ts'

/** Initial turn and step positions for a Session without boundary events. */
export function initialTurnBoundary(): TurnBoundaryProjection {
  return {
    openTurnStartSeq: null,
    lastStepStartSeq: null,
    lastStepBoundary: null,
    lastTurn: 0,
  }
}

/** Fold one committed Session event into the turn-boundary state. */
export function foldTurnBoundaryEvent(
  state: TurnBoundaryProjection,
  event: SessionEvent,
): TurnBoundaryProjection {
  switch (event.type) {
    case 'turn/start':
      return {
        ...state,
        openTurnStartSeq: event.seq,
        lastTurn: event.data.turn,
      }
    case 'turn/end':
      return {
        ...state,
        openTurnStartSeq: null,
      }
    case 'step/start':
      return {
        ...state,
        lastStepStartSeq: event.seq,
        lastStepBoundary: { kind: 'start', seq: event.seq },
      }
    case 'step/end':
      return {
        ...state,
        lastStepBoundary: { kind: 'end', seq: event.seq },
      }
    default:
      return state
  }
}

/** Reconstruct turn and step positions from a Session event log. */
export function foldTurnBoundary(events: readonly SessionEvent[]): TurnBoundaryProjection {
  let state = initialTurnBoundary()
  for (const event of events) state = foldTurnBoundaryEvent(state, event)
  return state
}
