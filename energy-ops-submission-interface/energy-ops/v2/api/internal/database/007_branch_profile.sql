CREATE TABLE branch_profiles (
    branch_id bigint PRIMARY KEY REFERENCES branches(id),
    details jsonb NOT NULL DEFAULT '{}'
);
ALTER TABLE monthly_context ALTER COLUMN visitors DROP NOT NULL,
    ALTER COLUMN heating_degree_days DROP NOT NULL,
    ADD COLUMN visitor_source text NOT NULL DEFAULT 'visitors' CHECK (visitor_source IN ('visitors','operations'));
