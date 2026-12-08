-- 7 Dec 2026: a Wasm production generation is never used twice.
--
-- Taking an app off the list deletes its wasm_production row, and putting it
-- back made a new row at generation 1 again. The switch's clock item is keyed
-- by the generation and the commit (services/wasm-production.js look:
-- item:app:<id>@g<generation>-<sha>), so an app put back on an unchanged
-- commit named the item its first switch had already finished, and the switch
-- was not asked again (The Best Color, 7 Dec 2026, until a runner roll
-- changed the key).
--
-- A new row and each "Try again" now draw the generation from one sequence,
-- so no row of an app ever has a generation an earlier one had. It starts at
-- 1000: the list began on 7 Dec 2026, and every generation used before this
-- is 1 plus the number of times its row was tried again.

CREATE SEQUENCE IF NOT EXISTS wasm_production_generation_seq AS INTEGER START WITH 1000;

ALTER TABLE wasm_production ALTER COLUMN generation SET DEFAULT nextval('wasm_production_generation_seq');
