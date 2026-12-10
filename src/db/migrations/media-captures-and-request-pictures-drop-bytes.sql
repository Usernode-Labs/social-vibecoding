-- Media storage step 5, release 4: the review screenshots, bench trial
-- screenshots and request pictures are in the media store for good. Runs
-- once release 3 (readers that never select `data`) is on every web and
-- conductor process and the media-step5-backfill clock reported every row
-- moved. Refuse to discard bytes that were never moved, or a row without a
-- usable key. Hold the tables from the checks through the DDL so no writer
-- can race them. The migration runner supplies the transaction and bounded
-- lock wait. Reclaiming the space (VACUUM FULL) is separate maintenance.
DO $media_step5_drop$
DECLARE
  t text;
  invalid boolean;
BEGIN
  LOCK TABLE public.bot_capture_artifacts, public.bench_trial_artifacts,
    public.issue_screenshots IN ACCESS EXCLUSIVE MODE;
  FOREACH t IN ARRAY ARRAY['bot_capture_artifacts', 'bench_trial_artifacts', 'issue_screenshots'] LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE data IS NOT NULL)', t) INTO invalid;
    IF invalid THEN
      RAISE EXCEPTION 'Media column removal refused: % still contains bytes; complete its backfill first', t
        USING ERRCODE = '23514';
    END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE object_key IS NULL%s)', t,
      CASE WHEN t = 'issue_screenshots' THEN ''
        ELSE ' OR sha256 !~ ''^[a-f0-9]{64}$'' OR object_key IS DISTINCT FROM ''media/sha256/'' || sha256' END) INTO invalid;
    IF invalid THEN
      RAISE EXCEPTION 'Media column removal refused: % has a missing or inconsistent object key', t
        USING ERRCODE = '23514';
    END IF;
  END LOOP;

  -- Every foreign key and key index stays. The screenshots keep their hash,
  -- so their key is held to it, as step 4's tables are; a request picture
  -- keeps no hash of its own.
  FOREACH t IN ARRAY ARRAY['bot_capture_artifacts', 'bench_trial_artifacts'] LOOP
    EXECUTE format('ALTER TABLE public.%I
      DROP CONSTRAINT %I, DROP COLUMN data, ALTER COLUMN object_key SET NOT NULL,
      ADD CONSTRAINT %I CHECK (object_key = ''media/sha256/'' || sha256)',
      t, t || '_storage_check', t || '_storage_check');
  END LOOP;
  ALTER TABLE public.issue_screenshots
    DROP CONSTRAINT issue_screenshots_storage_check, DROP COLUMN data,
    ALTER COLUMN object_key SET NOT NULL;
END
$media_step5_drop$;
