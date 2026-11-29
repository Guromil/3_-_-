CREATE TABLE branch_plans (
    branch_id bigint PRIMARY KEY REFERENCES branches(id),
    revision bigint NOT NULL CHECK (revision > 0),
    floors jsonb NOT NULL CHECK (jsonb_typeof(floors) = 'array'),
    updated_by text REFERENCES accounts(login),
    updated_at timestamptz NOT NULL DEFAULT now()
);
