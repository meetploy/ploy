CREATE TABLE chunks (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	agent_id TEXT NOT NULL,
	content TEXT NOT NULL,
	embedding F32_BLOB(3) NOT NULL
);

CREATE INDEX chunks_agent_id ON chunks (agent_id);

INSERT INTO chunks (agent_id, content, embedding)
VALUES ('seed', 'seeded by a migration', vector32('[0.6,0.8,0]'));
