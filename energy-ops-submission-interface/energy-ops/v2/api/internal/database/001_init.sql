CREATE TABLE regions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL UNIQUE
);
CREATE TABLE branches (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    region_id bigint NOT NULL REFERENCES regions(id),
    code text NOT NULL UNIQUE,
    name text NOT NULL,
    branch_type text NOT NULL,
    address text NOT NULL,
    area numeric(12,2) NOT NULL CHECK (area > 0),
    floors int NOT NULL CHECK (floors BETWEEN 1 AND 24),
    hours text NOT NULL,
    contact text NOT NULL
);
CREATE INDEX branches_region_id ON branches(region_id, id);
CREATE TABLE accounts (
    login text PRIMARY KEY,
    name text NOT NULL,
    role text NOT NULL CHECK (role IN ('admin','director','regional','operations','employee')),
    password_hash bytea NOT NULL,
    region_id bigint REFERENCES regions(id),
    branch_id bigint REFERENCES branches(id),
    CHECK ((role = 'regional') = (region_id IS NOT NULL)),
    CHECK ((role = 'employee') = (branch_id IS NOT NULL))
);
CREATE TABLE sessions (
    token_hash bytea PRIMARY KEY,
    login text NOT NULL REFERENCES accounts(login) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE TABLE resources (
    code text PRIMARY KEY,
    name text NOT NULL,
    unit text NOT NULL
);
INSERT INTO resources VALUES
    ('electric','Электроэнергия','кВт·ч'), ('heat','Тепло','Гкал'),
    ('water','Вода','м³'), ('gas','Газ','м³');
CREATE TABLE meters (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    branch_id bigint NOT NULL REFERENCES branches(id),
    resource_code text NOT NULL REFERENCES resources(code),
    label text NOT NULL
);
CREATE INDEX meters_branch_resource ON meters(branch_id, resource_code);
CREATE TABLE readings (
    meter_id bigint NOT NULL REFERENCES meters(id),
    day date NOT NULL,
    value numeric(20,6) NOT NULL CHECK (value >= 0),
    actor text REFERENCES accounts(login),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(meter_id, day)
);
CREATE TABLE tariffs (
    region_id bigint NOT NULL REFERENCES regions(id),
    resource_code text NOT NULL REFERENCES resources(code),
    starts date NOT NULL,
    kopecks bigint NOT NULL CHECK (kopecks >= 0),
    PRIMARY KEY(region_id, resource_code, starts)
);
