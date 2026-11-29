CREATE TABLE branch_documents (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    branch_id bigint NOT NULL REFERENCES branches(id),
    title text NOT NULL,
    category text NOT NULL,
    day date NOT NULL,
    notes text NOT NULL DEFAULT '',
    filename text NOT NULL DEFAULT '',
    attachment bytea,
    created_by text REFERENCES accounts(login),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX documents_by_branch ON branch_documents(branch_id,day DESC,id DESC);
CREATE TABLE supplier_checks (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    branch_id bigint NOT NULL REFERENCES branches(id),
    meter_id bigint NOT NULL REFERENCES meters(id),
    fingerprint text NOT NULL UNIQUE,
    snapshot jsonb NOT NULL,
    reviewer text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX supplier_checks_by_branch ON supplier_checks(branch_id,id DESC);
