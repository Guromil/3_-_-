CREATE TABLE dictionaries (
    kind text NOT NULL CHECK (kind IN ('building','equipment','work')),
    code text NOT NULL,
    label text NOT NULL,
    PRIMARY KEY(kind,code)
);
INSERT INTO dictionaries VALUES
    ('work','inspection','Проверка расхода'),('work','cleaning','Уборка'),
    ('work','maintenance','Техническое обслуживание'),('work','calibration','Поверка счётчика'),
    ('work','repair','Ремонт'),('building','urban','Городское'),('building','district','Районное'),
    ('equipment','standard','Стандартное ОПС'),('equipment','weather_control','Погодозависимая автоматика');
ALTER TABLE work_orders ALTER COLUMN resource_code DROP NOT NULL, ALTER COLUMN month DROP NOT NULL;
ALTER TABLE work_orders ADD COLUMN kind text NOT NULL DEFAULT 'inspection',
    ADD COLUMN assignee text NOT NULL DEFAULT '',
    ADD COLUMN notes text NOT NULL DEFAULT '';

CREATE TABLE custom_fields (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    label text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('text','number','date','boolean'))
);
CREATE UNIQUE INDEX custom_fields_label ON custom_fields(lower(label));
CREATE TABLE custom_values (
    branch_id bigint NOT NULL REFERENCES branches(id),
    field_id bigint NOT NULL REFERENCES custom_fields(id),
    value jsonb NOT NULL,
    PRIMARY KEY(branch_id,field_id)
);
