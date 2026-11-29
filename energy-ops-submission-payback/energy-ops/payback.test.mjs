import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculatePayback } from './payback.mjs';

const manual = { source: 'manual', price: '90000', installation: '30000', maintenance: '6000', annualSaving: '36000', years: '5' };

test('payback subtracts installation and recurring service and returns a cumulative schedule', () => {
  const result = calculatePayback(manual);
  assert.equal(result.investment, 120000);
  assert.equal(result.annualNet, 30000);
  assert.equal(result.paybackMonths, 48);
  assert.equal(result.lifetimeNet, 30000);
  assert.equal(result.status, 'recovered');
  assert.deepEqual(result.cashFlow[0], { year: 0, movement: -120000, balance: -120000 });
  assert.equal(result.cashFlow[4].balance, 0);
  assert.equal(calculatePayback({ ...manual, years: '4' }).status, 'recovered');
  assert.equal(calculatePayback({ ...manual, installation: '30000.01' }).paybackMonths, 49);
  assert.equal(calculatePayback({ ...manual, years: '3' }).status, 'beyond_lifetime');
  assert.equal(calculatePayback({ ...manual, maintenance: '36000' }).status, 'no_positive_savings');
  assert.equal(calculatePayback({ ...manual, maintenance: '40000' }).lifetimeNet, -140000);
  assert.equal(calculatePayback({ ...manual, price: '0', installation: '0' }).paybackMonths, 0);
  for (const [key, value] of [['price', ''], ['maintenance', '-1'], ['years', '31'], ['annualSaving', '2.345']]) {
    assert.throws(() => calculatePayback({ ...manual, [key]: value }));
  }
});

test('history applies the savings rate to a full year of tariffs and readings for all selected meters', () => {
  const source = { ...manual, source: 'history', reduction: '12.5' };
  const network = {
    resources: [{ id: 'heat' }],
    meters: [{ id: 1, branch: 7, resource: 'heat', label: 'Основной' }, { id: 2, branch: 7, resource: 'heat', label: 'Резервный' },
      { id: 3, branch: 8, resource: 'heat', label: 'Другое отделение' }],
    intervals: [
      { meter: 1, starts: '2026-02-01', day: '2026-11-01', cost: 114000.04 },
      { meter: 1, starts: '2025-11-01', day: '2026-02-01', cost: 98000 },
      { meter: 2, starts: '2025-11-01', day: '2026-11-01', cost: 28000 },
      { meter: 3, starts: '2025-11-01', day: '2026-11-01', cost: 90000 }
    ]
  };
  const calculate = () => calculatePayback(source, network, 7, 'heat', '2026-10-01');
  const result = calculate();
  assert.deepEqual(result.history, { start: '2025-11-01', end: '2026-11-01', baselineCost: 240000.04, reduction: 12.5 });
  assert.equal(result.annualSaving, 30000.01);
  assert.equal(result.paybackMonths, 60);
  network.intervals[2].cost = null;
  assert.throws(calculate, /«Резервный».*без расчётной стоимости/);
  network.intervals[2].cost = 28000;
  network.intervals[2].starts = '2025-11-02';
  assert.throws(calculate, /«Резервный».*за весь год/);
});
