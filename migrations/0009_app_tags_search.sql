-- SPDX-License-Identifier: Apache-2.0

-- Adds the tags of an app to the search index. A column can't be added to an FTS5 table,
-- so the table is made again and filled from apps. As in 0001, the triggers keep it in step.
--
-- The tags are read from the manifest, so there is no second copy of them in apps. The
-- index gets them as JSON text, such as ["chat","self-hosted"]: tags are lowercase slugs,
-- and the tokenizer reads all punctuation as the space between words.
DROP TRIGGER apps_fts_insert;
DROP TRIGGER apps_fts_update;
DROP TRIGGER apps_fts_delete;
DROP TABLE apps_fts;

CREATE VIRTUAL TABLE apps_fts USING fts5 (
  id,
  label,
  tagline,
  description,
  category,
  tags,
  tokenize = 'unicode61 remove_diacritics 2'
);

INSERT INTO apps_fts (id, label, tagline, description, category, tags)
SELECT id, label, tagline, description, category, json_extract(manifest_json, '$.tags')
FROM apps WHERE status = 'published';

CREATE TRIGGER apps_fts_insert AFTER INSERT ON apps
WHEN NEW.status = 'published'
BEGIN
  INSERT INTO apps_fts (id, label, tagline, description, category, tags)
  VALUES (NEW.id, NEW.label, NEW.tagline, NEW.description, NEW.category, json_extract(NEW.manifest_json, '$.tags'));
END;

CREATE TRIGGER apps_fts_update AFTER UPDATE ON apps
BEGIN
  DELETE FROM apps_fts WHERE id = OLD.id;
  INSERT INTO apps_fts (id, label, tagline, description, category, tags)
  SELECT NEW.id, NEW.label, NEW.tagline, NEW.description, NEW.category, json_extract(NEW.manifest_json, '$.tags')
  WHERE NEW.status = 'published';
END;

CREATE TRIGGER apps_fts_delete AFTER DELETE ON apps
BEGIN
  DELETE FROM apps_fts WHERE id = OLD.id;
END;
