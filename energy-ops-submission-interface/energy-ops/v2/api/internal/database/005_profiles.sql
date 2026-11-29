CREATE TABLE account_profiles (
    login text PRIMARY KEY REFERENCES accounts(login) ON DELETE CASCADE,
    details jsonb NOT NULL DEFAULT '{}',
    preferences jsonb NOT NULL DEFAULT '{}'
);
