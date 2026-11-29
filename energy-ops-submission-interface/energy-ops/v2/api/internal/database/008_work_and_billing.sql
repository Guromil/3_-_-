CREATE FUNCTION interval_tariff(region bigint, resource text, first_day date, last_day date)
RETURNS bigint LANGUAGE sql STABLE AS $$
    SELECT rate.kopecks FROM tariffs rate
    WHERE rate.region_id=region AND rate.resource_code=resource AND rate.starts<=first_day
      AND NOT EXISTS (
          SELECT 1 FROM tariffs change
          WHERE change.region_id=region AND change.resource_code=resource
            AND change.starts>first_day AND change.starts<last_day
      )
    ORDER BY rate.starts DESC LIMIT 1
$$;

ALTER TABLE work_orders ADD COLUMN recurrence text NOT NULL DEFAULT ''
    CHECK (recurrence IN ('','weekly','monthly')),
    ADD COLUMN anchor_day int CHECK (anchor_day BETWEEN 1 AND 31),
    ADD COLUMN previous_work_id bigint UNIQUE REFERENCES work_orders(id);

ALTER TABLE branches ADD COLUMN branch_type_code text;
UPDATE branches b SET branch_type_code=d.code FROM dictionaries d
WHERE d.kind='building' AND d.label=b.branch_type;
UPDATE branch_profiles p SET details=jsonb_set(p.details,'{equipmentCode}',to_jsonb(d.code))
FROM dictionaries d WHERE d.kind='equipment' AND d.label=p.details->>'equipment';

CREATE INDEX readings_day_meter ON readings(day DESC,meter_id);
CREATE INDEX work_due_id ON work_orders(due,id);
CREATE INDEX branches_name_id ON branches(name,id);
