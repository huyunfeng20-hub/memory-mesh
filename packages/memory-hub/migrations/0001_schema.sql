-- Auto-exported D1 Schema for rocky-db (schema only, zero user data)

CREATE TABLE articles (id TEXT PRIMARY KEY, slug TEXT UNIQUE, title TEXT NOT NULL, excerpt TEXT, content TEXT, tags TEXT, status TEXT DEFAULT 'draft', related_fitness TEXT, related_readings TEXT, raw_source TEXT, draft_content TEXT, created_at INTEGER, updated_at INTEGER, published_at INTEGER);

CREATE TABLE entities (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    aliases TEXT,
    visibility TEXT NOT NULL DEFAULT 'public',
    first_seen TEXT,
    last_seen TEXT,
    mention_count INTEGER DEFAULT 0
  );

CREATE TABLE event_entities (
    event_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    role TEXT,
    PRIMARY KEY (event_id, entity_id)
  );

CREATE TABLE event_layers (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    layer TEXT NOT NULL,
    text TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private'
  );

CREATE TABLE event_links (
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    rel TEXT NOT NULL,
    PRIMARY KEY (from_id, to_id, rel)
  );

CREATE TABLE events (
    id TEXT PRIMARY KEY,
    date TEXT NOT NULL,
    type TEXT NOT NULL,
    subtype TEXT,
    visibility TEXT NOT NULL DEFAULT 'private',
    source TEXT,
    raw_source TEXT,
    title TEXT,
    summary TEXT,
    data_json TEXT,
    confidence REAL,
    origin_table TEXT,
    origin_id TEXT,
    created_at INTEGER,
    updated_at INTEGER
  );

CREATE TABLE logs (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'activity',
  activity_type TEXT,
  category TEXT,
  title TEXT,
  status TEXT,
  distance_km REAL,
  duration_seconds INTEGER,
  pace TEXT,
  avg_hr INTEGER,
  max_hr INTEGER,
  calories INTEGER,
  sleep_hours REAL,
  location TEXT,
  notes TEXT,
  mood TEXT,
  source TEXT DEFAULT 'manual',
  ai_confidence REAL,
  raw_input TEXT,
  parsed_json TEXT
, sleep_hours_min REAL, sleep_hours_max REAL, start_time TEXT, updated_at INTEGER, confidence TEXT, related_articles TEXT);

CREATE TABLE memory_spans (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    slug TEXT,
    date TEXT,
    title TEXT,
    sentence TEXT NOT NULL,
    embedding TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

CREATE TABLE schema_meta (k TEXT PRIMARY KEY, v TEXT);

CREATE TABLE sessions (
  token TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE weekly_asks (
    week TEXT PRIMARY KEY,
    questions_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

CREATE INDEX idx_events_date ON events(date DESC);

CREATE UNIQUE INDEX idx_events_origin ON events(origin_table, origin_id);

CREATE INDEX idx_events_pub ON events(visibility, date DESC);

CREATE INDEX idx_layers_event ON event_layers(event_id);

CREATE INDEX idx_logs_date ON logs(date);

CREATE INDEX idx_logs_kind ON logs(kind, date);

CREATE INDEX idx_memory_spans_src ON memory_spans(source, source_id);

