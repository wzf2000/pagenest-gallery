ALTER TABLE pages ADD COLUMN format TEXT NOT NULL DEFAULT 'plain' CHECK(format IN ('plain','markdown'));
