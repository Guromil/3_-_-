const monthly = /^\d{4}-(?:0[1-9]|1[0-2])-01$/;
const factors = {
  electric: ['электроснабжение', 'Проверьте ночное освещение и оборудование, которое остаётся включённым после закрытия.'],
  heat: ['отопление', 'Измерьте температуру в помещениях, проверьте открытые окна, герметичность и уставки отопления.'],
  water: ['вода', 'Проверьте ночное потребление и осмотрите сантехнику на предмет утечек.'],
  gas: ['газ', 'Поручите обслуживающей организации проверить режим работы газового оборудования.']
};
const demoBranches = ['Кедровое', 'Берёзовое', 'Сосновое', 'Лесное', 'Речное', 'Озёрное', 'Степное'];
const demoNextMonth = '2026-11-01';

export function initAnalytics(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS benchmark_profiles (
      branch INTEGER PRIMARY KEY REFERENCES branches, climate TEXT NOT NULL, heat_source TEXT NOT NULL,
      building TEXT NOT NULL, equipment TEXT NOT NULL, weekly_hours REAL NOT NULL CHECK(weekly_hours > 0)
    );
    CREATE TABLE IF NOT EXISTS monthly_context (
      branch INTEGER NOT NULL REFERENCES branches, month TEXT NOT NULL, hdd REAL, visitors INTEGER,
      visitor_source TEXT NOT NULL DEFAULT 'visitors' CHECK(visitor_source IN ('visitors','operations')),
      PRIMARY KEY(branch, month), CHECK (hdd >= 0), CHECK (visitors >= 0)
    );
    CREATE TABLE IF NOT EXISTS demo_migrations (id TEXT PRIMARY KEY);
  `);
  if (!db.prepare('PRAGMA table_info(monthly_context)').all().some(column => column.name === 'visitor_source')) {
    db.exec("ALTER TABLE monthly_context ADD COLUMN visitor_source TEXT NOT NULL DEFAULT 'visitors' CHECK(visitor_source IN ('visitors','operations'))");
  }
}

export function saveBenchmark(db, branch, body) {
  if (!db.prepare('SELECT 1 FROM branches WHERE id=?').get(branch)) throw new Error('Отделение не найдено.');
  const fields = ['climate', 'heat_source', 'building', 'equipment'];
  const tags = fields.map(key => typeof body[key] === 'string' ? body[key].trim() : '');
  if (tags.some(value => !value || value.length > 120) ||
      !Number.isFinite(body.weekly_hours) || body.weekly_hours <= 0 || body.weekly_hours > 168) {
    throw new Error('Укажите климатическую группу, отопление, категорию здания, оборудование и часы в неделю (до 168).');
  }
  db.prepare(`INSERT INTO benchmark_profiles VALUES (?,?,?,?,?,?) ON CONFLICT(branch) DO UPDATE SET
    climate=excluded.climate,heat_source=excluded.heat_source,building=excluded.building,
    equipment=excluded.equipment,weekly_hours=excluded.weekly_hours`).run(branch, ...tags, body.weekly_hours);
}

export function saveMonth(db, branch, { month, hdd, visitors, visitor_source = 'visitors' }) {
  if (!db.prepare('SELECT 1 FROM branches WHERE id=?').get(branch)) throw new Error('Отделение не найдено.');
  if (typeof month !== 'string' || !monthly.test(month) || !['visitors', 'operations'].includes(visitor_source) ||
      (hdd !== null && (!Number.isFinite(hdd) || hdd < 0 || hdd > 4000)) ||
      (visitors !== null && (!Number.isSafeInteger(visitors) || visitors < 0 || visitors > 10_000_000))) {
    throw new Error('Проверьте месяц, градусо-сутки и посещаемость.');
  }
  db.prepare(`INSERT INTO monthly_context (branch, month, hdd, visitors, visitor_source) VALUES (?,?,?,?,?) ON CONFLICT(branch,month) DO UPDATE SET
    hdd=excluded.hdd, visitors=excluded.visitors, visitor_source=excluded.visitor_source`).run(branch, month, hdd, visitors, visitor_source);
}

function shiftMonth(month, offset) {
  const date = new Date(month + 'T00:00:00Z');
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0, 10);
}

export function seedBenchmark(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare("INSERT OR IGNORE INTO demo_migrations VALUES ('benchmark-v1')").run().changes) {
      db.exec('COMMIT');
      return;
    }
    const insertBranch = db.prepare(`INSERT INTO branches (name,region,type,address,area,floors,hours,contact)
      VALUES (?,?,?, ?,?,1,'09:00–18:00','Демо · служба эксплуатации')`);
    const branchMeters = db.prepare('SELECT id,resource FROM meters WHERE branch=?');
    for (const [index, label] of demoBranches.entries()) {
      const cold = index < 6;
      const region = cold ? 'Северный регион' : 'Южный регион';
      const area = 180 + index * 8;
      const branch = Number(insertBranch.run('ОПС ' + label, region, 'Городское', 'Учебный адрес, ' + (index + 1), area).lastInsertRowid);
      db.prepare('INSERT INTO meters (branch,resource,label) SELECT ?,id,name FROM resources').run(branch);
      db.prepare(`INSERT OR IGNORE INTO tariffs VALUES ('heat',?,'2024-01-01',267000),
        ('electric',?,'2024-01-01',730),('water',?,'2024-01-01',5900),('gas',?,'2024-01-01',880)`).run(region, region, region, region);
      saveBenchmark(db, branch, { climate: cold ? 'Холодный' : 'Тёплый', heat_source: 'Центральное',
        building: 'Кирпич, типовое утепление', equipment: 'Стандартное ОПС', weekly_hours: 54 });
      for (const { id, resource } of branchMeters.all(branch)) {
        let value = 1000;
        db.prepare('INSERT INTO readings VALUES (?,?,?)').run(id, '2024-10-01', value);
        for (let n = 0; n < 25; n++) {
          const month = shiftMonth('2024-10-01', n);
          const monthNo = Number(month.slice(5, 7)) - 1;
          const hdd = Math.max(0, Math.round(([790, 690, 540, 260, 65, 4, 0, 0, 105, 355, 565, 740][monthNo]
            + ((n * 13 + index * 9) % 47) - 23) * (cold ? 1 : 0.44)));
          const visitors = 1900 + index * 100 + (n % 5) * 40;
          if (resource === 'heat') saveMonth(db, branch, { month, hdd, visitors });
          const anomaly = index === 0 && n >= 22 ? 1.67 : 1;
          const used = ({ heat: area * hdd * 0.000085 * (0.94 + index * 0.024) * anomaly,
            electric: area * (5.4 + (n % 3) * 0.45), water: visitors * 0.0086, gas: 0 })[resource] ?? 0;
          value = Math.round((value + used) * 1000) / 1000;
          db.prepare('INSERT INTO readings VALUES (?,?,?)').run(id, shiftMonth(month, 1), value);
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function seedDemoReviewContext(db) {
  const insert = db.prepare(`INSERT OR IGNORE INTO monthly_context (branch, month, hdd, visitors, visitor_source)
    SELECT history.branch, ?, history.hdd, history.visitors, history.visitor_source FROM monthly_context history JOIN branches ON branches.id=history.branch
    WHERE history.month=? AND branches.name=?`);
  for (const label of demoBranches) insert.run(demoNextMonth, shiftMonth(demoNextMonth, -12), 'ОПС ' + label);
}

export function demoReviewReadings(db, allowed) {
  const candidates = db.prepare(`SELECT branches.id AS branch, branches.name, meters.id AS meter, readings.value, monthly_context.hdd, branches.area
    FROM branches JOIN meters ON meters.branch=branches.id AND meters.resource='heat'
    JOIN readings ON readings.meter=meters.id AND readings.day=?
    JOIN monthly_context ON monthly_context.branch=branches.id AND monthly_context.month=? ORDER BY meters.id`).all(demoNextMonth, demoNextMonth);
  const multipliers = new Map(demoBranches.map((label, index) => ['ОПС ' + label, index === 0 ? 1.05 : 0.94 + index * 0.024]));
  const nextDay = shiftMonth(demoNextMonth, 1);
  const result = [['meter', 'day', 'value']];
  for (const reading of candidates) {
    const factor = multipliers.get(reading.name);
    if (!allowed.has(reading.branch) || factor == null || !(reading.hdd >= 30)) continue;
    const used = reading.area * reading.hdd * 0.000085 * factor;
    result.push([reading.meter, nextDay, number(reading.value + used, 3)]);
  }
  return result;
}

const median = numbers => {
  const ordered = [...numbers].sort((a, b) => a - b);
  const upper = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[upper] : (ordered[upper - 1] + ordered[upper]) / 2;
};
const number = (value, digits = 2) => Number(value.toFixed(digits));

const daysBetween = (start, end) => (Date.parse(end) - Date.parse(start)) / 86_400_000;

function monthlyWeight(start, end, monthlyHistory) {
  if (!monthlyHistory) return daysBetween(start, end);
  let weight = 0;
  for (let month = start.slice(0, 7) + '-01'; month < end; month = shiftMonth(month, 1)) {
    const next = shiftMonth(month, 1);
    const hdd = monthlyHistory.get(month);
    if (hdd == null) return null;
    const days = daysBetween(start > month ? start : month, end < next ? end : next);
    weight += hdd * days / daysBetween(month, next);
  }
  return weight;
}

function collectMeasurements(db, network, resource, month, end) {
  const metersByBranch = new Map();
  const intervalsByMeter = new Map();
  for (const meter of network.meters) {
    if (meter.resource !== resource) continue;
    if (!metersByBranch.has(meter.branch)) metersByBranch.set(meter.branch, []);
    metersByBranch.get(meter.branch).push(meter.id);
    intervalsByMeter.set(meter.id, []);
  }
  for (const row of network.intervals) {
    if (row.starts < end && row.day > month) intervalsByMeter.get(row.meter)?.push(row);
  }
  const weather = new Map();
  if (resource === 'heat') {
    const history = db.prepare('SELECT branch, month, hdd FROM monthly_context WHERE month >= ? AND month < ?')
      .all(shiftMonth(month, -3), shiftMonth(month, 4));
    for (const item of history) {
      if (!weather.has(item.branch)) weather.set(item.branch, new Map());
      weather.get(item.branch).set(item.month, item.hdd);
    }
  }
  const measurements = new Map();
  for (const site of network.branches) {
    const meters = metersByBranch.get(site.id) ?? [];
    if (!meters.length) {
      measurements.set(site.id, { state: 'no_meter' });
      continue;
    }
    let used = 0;
    let estimated = false;
    let complete = true;
    const rates = new Set();
    for (const meter of meters) {
      const rows = intervalsByMeter.get(meter).sort((a, b) => a.starts.localeCompare(b.starts));
      if (!rows.length || rows[0].starts > month || rows.at(-1).day < end ||
          rows.some((row, index) => index > 0 && row.starts !== rows[index - 1].day)) {
        complete = false;
        break;
      }
      for (const row of rows) {
        rates.add(row.rate);
        if (row.starts >= month && row.day <= end) {
          used += row.used;
          continue;
        }
        estimated = true;
        if (daysBetween(row.starts, row.day) > 62) {
          complete = false;
          break;
        }
        const history = resource === 'heat' ? weather.get(site.id) ?? new Map() : null;
        const intervalWeight = monthlyWeight(row.starts, row.day, history);
        const intersectionWeight = monthlyWeight(row.starts < month ? month : row.starts, row.day > end ? end : row.day, history);
        if (!(intervalWeight > 0) || intersectionWeight == null) {
          complete = false;
          break;
        }
        used += row.used * intersectionWeight / intervalWeight;
      }
      if (!complete) break;
    }
    measurements.set(site.id, complete ? { state: estimated ? 'estimated' : 'actual', used,
      rate: rates.size === 1 ? [...rates][0] : null } : { state: 'missing' });
  }
  return measurements;
}

function periodAnalysis(db, network, resource, month) {
  const measuredResource = network.resources.find(item => item.id === resource);
  if (!monthly.test(month) || !measuredResource) {
    throw new Error('Выберите отделение, ресурс и месяц.');
  }
  const profiles = new Map(db.prepare('SELECT * FROM benchmark_profiles').all().map(item => [item.branch, item]));
  const contexts = new Map(db.prepare('SELECT * FROM monthly_context WHERE month=?').all(month).map(item => [item.branch, item]));
  const measurements = collectMeasurements(db, network, resource, month, shiftMonth(month, 1));
  return { month, measuredResource, profiles, contexts, measurements };
}

function assess(network, branch, period, regional) {
  const { month, measuredResource, profiles, contexts, measurements } = period;
  const resource = measuredResource.id;
  const profile = profiles.get(branch.id) ?? null;
  const context = contexts.get(branch.id) ?? null;
  const reading = measurements.get(branch.id);
  const gaps = [];
  if (!profile) gaps.push('Параметры сравнения');
  if (context?.visitors == null) gaps.push('Посещаемость');
  if (resource === 'heat' && context?.hdd == null) gaps.push('Градусо-сутки');
  if (reading.state === 'no_meter') gaps.push('Счётчик');
  if (reading.state === 'missing' || reading.state === 'estimated') gaps.push('Показания на границах месяца');
  const common = { profile, context, month, resource, unit: measuredResource.unit, resourceName: measuredResource.name,
    regional, gaps, measurement: reading.state,
    measured: reading.state === 'actual' ? number(reading.used, 3) : null,
    estimate: reading.state === 'estimated' ? number(reading.used, 3) : null };
  const reason = (message, state = 'incomplete') => ({ ...common, message, state, peers: [] });
  if (!profile) return reason('Заполните параметры сопоставления в карточке аналитики.');
  if (!context || context.visitors == null) return reason('Добавьте посещаемость за месяц.');
  if (resource === 'heat' && context.hdd == null) return reason('Добавьте градусо-сутки отопления за месяц.');
  if (resource === 'heat' && context.hdd < 30) return reason('Вне отопительного сравнения: менее 30 °C·сут за месяц.', 'off_season');
  if (reading.state === 'estimated') return reason('Расход оценён по соседним показаниям. Добавьте показания на границах месяца для расчёта отклонения.');
  if (reading.state !== 'actual') return reason('Нужны показания всех счётчиков ресурса, покрывающие весь месяц.');
  const measure = (site, weather) => {
    const record = measurements.get(site.id);
    if (record.state !== 'actual') return null;
    const denominator = site.area * (resource === 'heat' ? weather.hdd : 1);
    return { ...record, denominator, intensity: record.used / denominator,
      perVisitor: weather.visitors > 0 ? record.used / weather.visitors : null };
  };
  const target = measure(branch, context);
  const peers = [];
  for (const candidate of network.branches) {
    if (candidate.id === branch.id || (regional && candidate.region !== branch.region)) continue;
    const other = profiles.get(candidate.id);
    const weather = contexts.get(candidate.id);
    if (!other || !weather || weather.visitors == null || weather.visitor_source !== context.visitor_source ||
        (resource === 'heat' && weather.hdd < 30)) continue;
    if (candidate.type !== branch.type || ['climate', 'building', 'heat_source', 'equipment']
      .some(key => other[key].toLocaleLowerCase('ru') !== profile[key].toLocaleLowerCase('ru'))) continue;
    if (candidate.area / branch.area < 0.67 || candidate.area / branch.area > 1.5 ||
        Math.abs(other.weekly_hours / profile.weekly_hours - 1) > 0.2) continue;
    const density = context.visitors / branch.area;
    if (density ? Math.abs(weather.visitors / candidate.area / density - 1) > 0.35 : weather.visitors !== 0) continue;
    const measured = measure(candidate, weather);
    if (measured) peers.push({ id: candidate.id, name: candidate.name, area: candidate.area, hours: other.weekly_hours,
      visitors: weather.visitors, hdd: weather.hdd, used: number(measured.used, 3), intensity: measured.intensity });
  }
  const overview = { ...common, peers, actual: common.measured,
    intensity: target.intensity, perVisitor: target.perVisitor === null ? null : number(target.perVisitor, 5) };
  if (peers.length < 3) return { ...overview, state: 'no_peers', message: 'Для сигнала нужно минимум три сопоставимых ОПС с полными показаниями.' };
  const rates = peers.map(peer => peer.intensity);
  const base = median(rates);
  if (!(base > 0)) return { ...overview, state: 'no_peers', message: 'Медианный расход сопоставимой группы равен нулю. Нужна ручная проверка.' };
  const mad = median(rates.map(rate => Math.abs(rate - base)));
  const threshold = Math.max(base * 1.25, base + 3 * 1.4826 * mad);
  const difference = Math.max(0, target.used - base * target.denominator);
  const flagged = target.intensity > threshold;
  const excessCost = flagged && target.rate != null ? difference * target.rate / 100 : null;
  return { ...overview, state: 'rated', baseline: number(base * target.denominator, 3), threshold: number(threshold * target.denominator, 3),
    deviation: number((target.intensity / base - 1) * 100, 1), flagged, excess: number(difference, 3),
    rate: target.rate == null ? null : target.rate / 100,
    excessCost: excessCost == null ? null : number(excessCost), savings: excessCost == null ? null : number(excessCost * 0.35),
    rank: 1 + peers.filter(peer => peer.intensity > target.intensity + 1e-12).length,
    recommendation: flagged ? (factors[resource]?.[1] ?? 'Проверьте показания и режим потребления.') : null };
}

export function benchmark(db, network, branchId, resource, month, { regional = false } = {}) {
  const branch = network.branches.find(item => item.id === branchId);
  if (!branch) throw new Error('Выберите отделение, ресурс и месяц.');
  return assess(network, branch, periodAnalysis(db, network, resource, month), regional);
}

export function chargeAlerts(db, network, branchId, from, to) {
  const rows = network.intervals.filter(row => row.branch === branchId && (!from || row.starts >= from) && (!to || row.day <= to));
  const result = { alerts: [], checked: 0, incomplete: 0, limited: false };
  if (!rows.length) return result;
  const branch = network.branches.find(site => site.id === branchId);
  const resources = [...new Set(rows.map(row => row.resource_id))];
  const first = from || rows.reduce((date, row) => row.starts < date ? row.starts : date, rows[0].starts);
  const end = to || rows.reduce((date, row) => row.day > date ? row.day : date, rows[0].day);
  const firstMonth = first.slice(0, 7) + '-01';
  const lastBoundary = end.slice(0, 7) + '-01';
  const earliest = shiftMonth(lastBoundary, -120);
  result.limited = firstMonth < earliest;
  for (let month = shiftMonth(lastBoundary, -1); month >= first && month >= earliest; month = shiftMonth(month, -1)) {
    const next = shiftMonth(month, 1);
    for (const resource of resources) {
      if (!rows.some(row => row.resource_id === resource && row.starts < next && row.day > month)) continue;
      const entry = assess(network, branch, periodAnalysis(db, network, resource, month), false);
      if (entry.state === 'rated') result.checked++;
      else if (entry.state !== 'off_season') result.incomplete++;
      if (entry.flagged) {
        const { resourceName, unit, actual, baseline, deviation, excessCost, recommendation } = entry;
        result.alerts.push({ month, resourceName, unit, actual, baseline, deviation, excessCost, recommendation });
      }
    }
  }
  return result;
}

export function regionalReview(db, network, resource, month, previous, region, { regional = true } = {}) {
  if (previous && (!monthly.test(previous) || previous >= month)) throw new Error('Месяц сравнения должен быть раньше выбранного месяца.');
  const current = periodAnalysis(db, network, resource, month);
  const reference = periodAnalysis(db, network, resource, previous || shiftMonth(month, -1));
  const summaries = new Map();
  const rows = [];
  for (const branch of network.branches) {
    if (region && region !== branch.region) continue;
    const row = assess(network, branch, current, regional);
    const earlier = assess(network, branch, reference, regional);
    const sameGroup = row.rank != null && earlier.rank != null && row.peers.length === earlier.peers.length &&
      row.peers.every((peer, index) => peer.id === earlier.peers[index].id);
    rows.push({ branch: branch.id, name: branch.name, region: branch.region, state: row.state, measurement: row.measurement,
      gaps: row.gaps, actual: row.measured, estimate: row.estimate, baseline: row.baseline, flagged: row.flagged,
      excessCost: row.excessCost, savings: row.savings, rank: row.rank, peers: row.peers.length,
      rankBefore: sameGroup ? earlier.rank : null, comparableRanks: sameGroup,
      deviation: row.deviation, deviationBefore: earlier.deviation, message: row.message });
    if (!summaries.has(branch.region)) summaries.set(branch.region, { region: branch.region, branches: 0, complete: 0, rated: 0,
      alerts: 0, priced: 0, excessCost: 0 });
    const summary = summaries.get(branch.region);
    summary.branches++;
    summary.complete += Number(row.gaps.length === 0);
    summary.rated += Number(row.state === 'rated');
    summary.alerts += Number(row.flagged === true);
    if (row.excessCost != null) {
      summary.priced++;
      summary.excessCost += row.excessCost;
    }
  }
  rows.sort((a, b) => Number(b.flagged === true) - Number(a.flagged === true) ||
    (b.excessCost ?? -Infinity) - (a.excessCost ?? -Infinity) || (b.deviation ?? -Infinity) - (a.deviation ?? -Infinity) || a.name.localeCompare(b.name, 'ru'));
  const regions = [...summaries.values()].sort((a, b) => b.excessCost - a.excessCost || b.alerts - a.alerts || a.region.localeCompare(b.region, 'ru'))
    .map(item => ({ ...item, excessCost: item.priced ? number(item.excessCost) : null }));
  return { month, previous: reference.month, unit: current.measuredResource.unit, regions, rows };
}

export function forecast(db, network, branch, resource, month, hdd, reduction) {
  if (!monthly.test(month) || !Number.isFinite(reduction) || reduction < 0 || reduction > 100 ||
      (resource === 'heat' && (!Number.isFinite(hdd) || hdd < 0 || hdd > 4000))) throw new Error('Проверьте месяц, погоду и процент снижения.');
  const end = shiftMonth(month, 1);
  const earlier = shiftMonth(month, -12);
  const season = network.intervals.filter(row => row.branch === branch && row.resource_id === resource &&
    row.starts === earlier && row.day === shiftMonth(earlier, 1));
  const meters = network.meters.filter(row => row.branch === branch && row.resource === resource);
  if (!meters.length || meters.length !== season.length) return { message: 'Для прогноза нужны полные показания этого месяца прошлого года.' };
  const old = db.prepare('SELECT hdd FROM monthly_context WHERE branch=? AND month=?').get(branch, earlier);
  if (resource === 'heat' && !(old?.hdd >= 30)) return { message: 'Добавьте градусо-сутки прошлого сезона за этот месяц.' };
  const raw = season.reduce((sum, row) => sum + row.used, 0);
  const estimate = raw * (resource === 'heat' ? hdd / old.hdd : 1);
  const region = network.branches.find(item => item.id === branch).region;
  const tariff = db.prepare('SELECT kopecks FROM tariffs WHERE region=? AND resource=? AND starts<? ORDER BY starts DESC LIMIT 1').get(region, resource, end)?.kopecks;
  return { baseline: number(estimate, 3), scenario: number(estimate * (1 - reduction / 100), 3),
    saving: tariff == null ? null : number(estimate * reduction / 100 * tariff / 100), referenceMonth: earlier };
}

export function compareHeatEffect(db, network, branch, { before, after, months }, options) {
  if (!monthly.test(before) || !monthly.test(after) || !Number.isSafeInteger(months) ||
      months < 3 || months > 12 || shiftMonth(before, months) > after) {
    throw new Error('Укажите два непересекающихся периода в порядке «до → после», по 3–12 месяцев.');
  }
  const periods = [before, after].map(start => {
    const rows = Array.from({ length: months }, (_, index) => benchmark(db, network, branch, 'heat', shiftMonth(start, index), options))
      .filter(row => row.baseline > 0);
    const actual = rows.reduce((sum, row) => sum + row.actual, 0);
    const baseline = rows.reduce((sum, row) => sum + row.baseline, 0);
    return { count: rows.length, actual: number(actual, 3), baseline: number(baseline, 3),
      relative: baseline > 0 ? actual / baseline : null };
  });
  if (periods.some(item => item.count < 3)) return { message: 'Для каждого периода нужны минимум три отопительных месяца с сопоставимой группой.' };
  const [initial, result] = periods;
  return { periods, change: number((result.relative - initial.relative) * 100, 1) };
}

export async function explainWithLocalModel(model, result, question) {
  if (typeof question !== 'string' || !question.trim() || question.length > 600) throw new Error('Введите вопрос длиной до 600 символов.');
  if (result.message) return result.message;
  const decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
  const assessment = `Расход ${decimal.format(result.actual)} ${result.unit} ${result.flagged ? 'превысил' : 'остался в пределах'} порог${result.flagged ? '' : 'а'} ` +
    `${decimal.format(result.threshold)} ${result.unit}. Ориентир по группе из ${result.peers.length} сопоставимых ОПС составляет ${decimal.format(result.baseline)} ${result.unit}.`;
  if (/(почему|причина|как.*определ|условие)/iu.test(question) && /(аномал|сигнал|отклон)/iu.test(question)) return assessment;
  const estimate = result.savings == null ? '' : ` При устранении 35% отклонения сценарная экономия составит ${decimal.format(result.savings)} ₽.`;
  const facts = [assessment + estimate, result.recommendation].filter(Boolean).join(' ');
  if (!model) return facts;
  let response;
  try {
    response = await fetch('http://127.0.0.1:11434/api/chat', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(75_000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, stream: false, think: false,
        options: { num_ctx: 2048, num_predict: 124, temperature: 0.2 }, messages: [
          { role: 'system', content: 'Кратко отвечай по-русски и по приведённым фактам. Причины перерасхода считай гипотезами. Оценка экономии не влияет на сигнал.' },
          { role: 'user', content: `Данные: ${facts}\nВопрос: ${question.trim()}` }
        ] })
    });
  } catch {
    throw new Error('Локальная модель не ответила. Проверьте Ollama и имя модели.');
  }
  if (!response.ok) throw new Error('Ollama не смог запустить выбранную модель.');
  const answer = (await response.json()).message?.content;
  if (typeof answer !== 'string' || !answer.trim()) throw new Error('Модель вернула пустой ответ.');
  return answer.trim().slice(0, 5000);
}
