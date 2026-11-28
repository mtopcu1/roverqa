-- Control now deletes an outbox frame once the agent acks it; drop the acked frames kept so far.
DELETE FROM agent_outbox WHERE acked_at IS NOT NULL;
