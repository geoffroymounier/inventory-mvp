-- Adaptyv inventory | SQLite schema for the runnable MVP
-- IDs are application-issued text (barcodes and supplier references are separate).
-- Use UTC timestamps. Quantities use the material's stock_unit throughout.
BEGIN;

-- Physical identity. Wells, tubes, plates, boxes, racks and locations share this table.
-- Parentage lives exclusively in placement/move events. Use stable IDs for wells.
CREATE TABLE container (
    id text PRIMARY KEY,
    kind text NOT NULL,
    label text NOT NULL,
    barcode text UNIQUE
);

CREATE TABLE material (
    id text PRIMARY KEY,
    name text NOT NULL,
    category text NOT NULL,
    stock_unit text NOT NULL,
    requires_qc boolean NOT NULL DEFAULT true
);

CREATE TABLE supplier (
    id text PRIMARY KEY,
    name text NOT NULL
);

-- Tracks deliveries; purchase planning is external.
CREATE TABLE receipt (
    id text PRIMARY KEY,
    supplier_id text NOT NULL REFERENCES supplier(id),
    delivery_ref text NOT NULL,
    purchase_order_ref text,
    received_at TEXT NOT NULL,
    UNIQUE (supplier_id, delivery_ref)
);

-- Each derived lot gets a fresh ID. Its producing event identifies its inputs.
CREATE TABLE lot (
    id text PRIMARY KEY,
    material_id text NOT NULL REFERENCES material(id),
    origin text NOT NULL CHECK (origin IN ('purchased','derived')),
    supplier_id text REFERENCES supplier(id),
    supplier_lot_ref text,
    expires_at TEXT,
    CHECK ((origin = 'purchased' AND supplier_id IS NOT NULL)
        OR (origin = 'derived' AND supplier_id IS NULL AND supplier_lot_ref IS NULL)),
    UNIQUE (material_id, supplier_id, supplier_lot_ref)
);

CREATE TABLE certificate (
    id text PRIMARY KEY,
    lot_id text NOT NULL REFERENCES lot(id),
    document_ref text NOT NULL
);

-- One row per actual experiment and one row per executed step attempt.
-- planned -> running -> finished/aborted; finished may reopen as running, aborted is terminal.
CREATE TABLE experiment (
    id text PRIMARY KEY,
    name text NOT NULL,
    status text NOT NULL DEFAULT 'planned'
        CHECK (status IN ('planned','running','finished','aborted'))
);

CREATE TABLE step_run (
    id text PRIMARY KEY,
    experiment_id text NOT NULL REFERENCES experiment(id),
    step_name text NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    repeat_of_step_run_id text REFERENCES step_run(id),
    CHECK (finished_at IS NULL OR finished_at >= started_at),
    CHECK (repeat_of_step_run_id <> id)
);

-- One row per vessel used by a step attempt, including steps with no stock changes.
CREATE TABLE step_run_container (
    step_run_id text NOT NULL REFERENCES step_run(id),
    container_id text NOT NULL REFERENCES container(id),
    PRIMARY KEY (step_run_id, container_id)
);

-- (S4,S2) means S4 required S2. Validate longer dependency cycles at write time.
CREATE TABLE step_run_dependency (
    step_run_id text NOT NULL REFERENCES step_run(id),
    depends_on_run_id text NOT NULL REFERENCES step_run(id),
    PRIMARY KEY (step_run_id, depends_on_run_id),
    CHECK (step_run_id <> depends_on_run_id)
);

-- One recorded action. Issue a fresh ID for each action; the primary key rejects reuse.
CREATE TABLE inventory_event (
    id text PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN (
        'receive','transfer','split','pool','produce','consume','discard',
        'ship','place','move','qc'
    )),
    step_run_id text REFERENCES step_run(id),
    receipt_id text REFERENCES receipt(id),
    actor_id text NOT NULL,
    occurred_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Order actions at the same effective instant using a write-side sequence.
    event_order bigint NOT NULL UNIQUE,
    moved_container_id text REFERENCES container(id),
    to_parent_id text REFERENCES container(id),
    CHECK ((kind = 'receive') = (receipt_id IS NOT NULL)),
    CHECK (
        (kind IN ('place','move') AND moved_container_id IS NOT NULL AND to_parent_id IS NOT NULL)
        OR (kind NOT IN ('place','move') AND moved_container_id IS NULL AND to_parent_id IS NULL)
    ),
    CHECK (to_parent_id <> moved_container_id)
);

-- A split has one debit and one or more credits. A pure relocation has zero entries.
CREATE TABLE stock_entry (
    event_id text NOT NULL REFERENCES inventory_event(id),
    line_no integer NOT NULL CHECK (line_no > 0),
    lot_id text NOT NULL REFERENCES lot(id),
    container_id text NOT NULL REFERENCES container(id),
    quantity_delta numeric NOT NULL CHECK (quantity_delta <> 0),
    PRIMARY KEY (event_id, line_no)
);

-- Append QC decisions as events. Actor and timestamps come from the event.
CREATE TABLE qc_decision (
    event_id text PRIMARY KEY REFERENCES inventory_event(id),
    lot_id text NOT NULL REFERENCES lot(id),
    outcome text NOT NULL CHECK (outcome IN ('passed','failed','hold')),
    reason text
);

CREATE INDEX stock_by_lot_container ON stock_entry(lot_id, container_id);
CREATE INDEX moves_by_container ON inventory_event(moved_container_id, occurred_at, event_order);
CREATE INDEX event_by_step ON inventory_event(step_run_id);
CREATE INDEX runs_by_experiment ON step_run(experiment_id);
CREATE INDEX qc_by_lot ON qc_decision(lot_id);

-- Immediate parent. Follow parents recursively to find the bench/freezer.
-- For location at time T, replace CURRENT_TIMESTAMP with T before ranking.
CREATE VIEW current_container_location AS
SELECT c.id AS container_id, p.to_parent_id AS parent_id
FROM container c
LEFT JOIN (
    SELECT moved_container_id, to_parent_id, row_number() OVER (
        PARTITION BY moved_container_id ORDER BY occurred_at DESC, event_order DESC
    ) AS position_rank
    FROM inventory_event
    WHERE kind IN ('place','move') AND occurred_at <= CURRENT_TIMESTAMP
) p ON p.moved_container_id = c.id AND p.position_rank = 1;

CREATE VIEW stock_balance AS
SELECT s.lot_id, s.container_id, sum(s.quantity_delta) AS quantity
FROM stock_entry s JOIN inventory_event e ON e.id = s.event_id
WHERE e.occurred_at <= CURRENT_TIMESTAMP
GROUP BY s.lot_id, s.container_id;

-- Write-side rules across rows (perform in one transaction):
-- 1. Serialize concurrent writes on affected containers. Verify current parent,
--    reject containment cycles, and prevent negative balances, including on replay
--    after a backdated event. Register initial placements explicitly.
-- 2. Enforce event-specific line counts, signs, compatible units and lot identity.
--    Transfers balance by lot; production may change material and unit. A pool uses
--    a new output lot. Record independent well-to-well transfers as separate events.
-- 3. Record a debit for all remaining stock when discarding a filled container.
-- 4. Require one qc_decision for each qc event. Validate receipt/lot supplier match.
-- 5. Keep events and entries append-only.
-- 6. stock_balance is on-hand quantity. A usability policy additionally considers
--    current QC, expiry and storage history; reservations belong to planning.
--    lot.expires_at is a lot-wide deadline. Condition-specific expiry requires
--    an explicit stability policy and storage-condition history beyond this sketch.
COMMIT;
