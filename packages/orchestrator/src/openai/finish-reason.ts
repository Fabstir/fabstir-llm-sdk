// The node's stream_end reason ('stop' | 'length' | 'cancelled'; undefined from a node that did not say) in each
// API's own terms (0.9.0 F3, IMPLEMENTATION-ORCHESTRATOR-OPENAI-DAEMON). A completed tool call wins over both in chat.

/** Chat completions: `length` when cut by max_tokens, else `stop`. */
export function finishFromNode(nodeReason?: string): 'length' | 'stop' {
  return nodeReason === 'length' ? 'length' : 'stop';
}

/** Responses API: a reply cut at max_tokens is `incomplete` (F3b); anything else completed. */
export function responsesEndState(nodeReason?: string): { status: string; incomplete_details?: { reason: string } } {
  return finishFromNode(nodeReason) === 'length'
    ? { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }
    : { status: 'completed' };
}
