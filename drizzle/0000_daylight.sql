CREATE TABLE grocery_requests (
  id TEXT PRIMARY KEY NOT NULL,
  items TEXT NOT NULL,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX grocery_requests_created_at ON grocery_requests (created_at DESC);
--> statement-breakpoint
CREATE TABLE check_ins (
  id TEXT PRIMARY KEY NOT NULL,
  check_in_date TEXT NOT NULL,
  sentiment TEXT NOT NULL CHECK (sentiment IN ('positive', 'neutral', 'negative', 'mixed', 'unclear')),
  summary TEXT NOT NULL,
  suggestion TEXT,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX check_ins_date ON check_ins (check_in_date DESC, updated_at DESC);
--> statement-breakpoint
CREATE TABLE voice_session_limits (
  visitor_id TEXT PRIMARY KEY NOT NULL,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);
