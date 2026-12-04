-- A card's text after an edit, so the history can show what the edit changed and bring an old text back
-- (server/history.ts recordText). changer_id NULL: the text as it stood before the first edit recorded here.
-- `version` is cards.version, the card_history row of the edit. `since`: when the changer's run of quick saves began.
CREATE TABLE card_texts (
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  changer_id TEXT,
  since INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (card_id, version)
);
