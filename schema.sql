CREATE TABLE IF NOT EXISTS meals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,          -- локальная дата YYYY-MM-DD
  time TEXT,                   -- локальное время HH:MM
  ts INTEGER NOT NULL,         -- unix-время создания
  name TEXT NOT NULL,
  grams REAL DEFAULT 0,
  kcal REAL NOT NULL,
  protein REAL NOT NULL,
  fat REAL NOT NULL,
  carbs REAL NOT NULL,
  items TEXT,                  -- JSON со списком компонентов
  note TEXT,
  file_id TEXT,                -- file_id фото в Telegram (для исправлений)
  source TEXT                  -- photo | text | favorite
);
CREATE INDEX IF NOT EXISTS idx_meals_date ON meals(date);

CREATE TABLE IF NOT EXISTS favorites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  grams REAL DEFAULT 0,
  kcal REAL NOT NULL,
  protein REAL NOT NULL,
  fat REAL NOT NULL,
  carbs REAL NOT NULL,
  items TEXT,
  created INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS state (
  key TEXT PRIMARY KEY,
  value TEXT,
  ts INTEGER
);
