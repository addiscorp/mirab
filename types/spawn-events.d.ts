/** The sole local event envelope. Raw payloads never leave the local socket. */
export type AgentEvent = {
    session: string;
    agent: string;
    type: 'busy' | 'idle' | 'tool_start' | 'tool_end' | 'waiting' | 'message';
    tool?: string;
    text?: string;
    ts: string;
    raw: unknown;
};
export type AgentState = 'unknown' | Exclude<AgentEvent['type'], 'message' | 'tool_end'>;
export type SessionState = {
    state: AgentState;
    tool?: string;
    lastActivity: string;
    agentSessionId?: string;
    transcriptPath?: string;
};
export declare function applyEvent(state: SessionState, event: AgentEvent): void;
