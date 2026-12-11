-- The creator records the conventions and toolchain that the project received.
ALTER TABLE apps ADD COLUMN tables_starter TEXT
  CHECK (tables_starter IS NULL OR (framework = 2 AND tables_starter = 'react-vite'));
