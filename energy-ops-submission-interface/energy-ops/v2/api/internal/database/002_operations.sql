CREATE TABLE monthly_context (
    branch_id bigint NOT NULL REFERENCES branches(id),
    month date NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
    heating_degree_days int NOT NULL CHECK (heating_degree_days >= 0),
    visitors int NOT NULL CHECK (visitors >= 0),
    PRIMARY KEY(branch_id, month)
);
CREATE TABLE work_orders (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    branch_id bigint NOT NULL REFERENCES branches(id),
    resource_code text NOT NULL REFERENCES resources(code),
    month date NOT NULL,
    title text NOT NULL,
    due date NOT NULL,
    created_by text NOT NULL REFERENCES accounts(login),
    completed_at timestamptz,
    completed_by text REFERENCES accounts(login),
    UNIQUE(branch_id, resource_code, month)
);
CREATE INDEX work_open_due ON work_orders(due) WHERE completed_at IS NULL;
