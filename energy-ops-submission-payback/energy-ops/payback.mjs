const maxRubles = 1_000_000_000_000;

function money(value, label) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d{1,2})?$/.test(value) || Number(value) > maxRubles) {
    throw new Error(`Укажите «${label}» в рублях, до двух знаков после запятой.`);
  }
  return Math.round(Number(value) * 100);
}

function savingsFromHistory(network, branch, resource, month, reduction) {
  const year = Number(month?.slice(0, 4));
  if (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(month) || year < 2 || year >= 9999) {
    throw new Error('Выберите месяц для расчёта по начислениям.');
  }
  if (typeof reduction !== 'string' || !/^\d+(?:\.\d{1,2})?$/.test(reduction) || Number(reduction) > 100) {
    throw new Error('Укажите ожидаемое снижение расхода от 0 до 100%.');
  }
  if (!network.resources.some(item => item.id === resource)) throw new Error('Выберите действующий ресурс.');

  const last = new Date(month + 'T00:00:00Z');
  last.setUTCMonth(last.getUTCMonth() + 1);
  const end = last.toISOString().slice(0, 10);
  last.setUTCFullYear(last.getUTCFullYear() - 1);
  const start = last.toISOString().slice(0, 10);
  const meters = network.meters.filter(item => item.branch === branch && item.resource === resource);
  if (!meters.length) throw new Error('У отделения нет счётчиков выбранного ресурса. Можно ввести годовую экономию вручную.');
  const ids = new Set(meters.map(meter => meter.id));
  const intervalsByMeter = Map.groupBy(network.intervals.filter(row => ids.has(row.meter) && row.starts >= start && row.day <= end),
    row => row.meter);
  let total = 0;
  for (const meter of meters) {
    const intervals = (intervalsByMeter.get(meter.id) ?? []).sort((a, b) => a.starts.localeCompare(b.starts));
    let cursor = start;
    for (const interval of intervals) {
      if (interval.starts !== cursor) break;
      if (interval.cost == null) {
        throw new Error(`Для счётчика «${meter.label}» есть интервал без расчётной стоимости. Проверьте тарифы или введите экономию вручную.`);
      }
      total += Math.round(interval.cost * 100);
      cursor = interval.day;
    }
    if (cursor !== end) {
      throw new Error(`Для счётчика «${meter.label}» нужны показания за весь год с ${start} до ${end}. Выберите другой месяц или введите экономию вручную.`);
    }
  }
  if (!Number.isSafeInteger(total) || total < 0 || total > maxRubles * 100) throw new Error('Проверьте годовую стоимость ресурса.');
  const basisPoints = BigInt(Math.round(Number(reduction) * 100));
  const saving = Number((BigInt(total) * basisPoints + 5000n) / 10000n);
  return { start, end, baselineCost: total / 100, reduction: Number(reduction), saving };
}

export function calculatePayback(input, network, branch, resource, month) {
  if (!input || !['manual', 'history'].includes(input.source)) throw new Error('Выберите источник оценки экономии.');
  const price = money(input.price, 'Оборудование');
  const installation = money(input.installation, 'Монтаж и пусконаладка');
  const maintenance = money(input.maintenance, 'Обслуживание за год');
  const years = Number(input.years);
  if (typeof input.years !== 'string' || !/^\d{1,2}$/.test(input.years) || years < 1 || years > 30) {
    throw new Error('Укажите срок службы от 1 до 30 лет.');
  }
  const history = input.source === 'history' ? savingsFromHistory(network, branch, resource, month, input.reduction) : null;
  const saving = history?.saving ?? money(input.annualSaving, 'Ожидаемая экономия за год');
  const investment = price + installation;
  const annualNet = saving - maintenance;
  const balance = year => (annualNet * year - investment) / 100;
  const recovered = annualNet > 0 && annualNet * years >= investment;
  return {
    investment: investment / 100, annualSaving: saving / 100, annualMaintenance: maintenance / 100, annualNet: annualNet / 100,
    years, lifetimeNet: balance(years),
    status: recovered ? 'recovered' : annualNet > 0 ? 'beyond_lifetime' : 'no_positive_savings',
    paybackMonths: recovered ? Math.ceil(investment * 12 / annualNet) : null,
    history: history && { start: history.start, end: history.end, baselineCost: history.baselineCost, reduction: history.reduction },
    cashFlow: Array.from({ length: years + 1 }, (_, year) => ({ year, movement: (year ? annualNet : -investment) / 100 || 0, balance: balance(year) }))
  };
}
