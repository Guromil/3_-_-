import ExcelJS from 'exceljs';
import { saveReading } from './store.mjs';

function csvRows(source) {
  const first = source.split(/\r?\n/, 1)[0];
  const delimiter = first.includes(';') ? ';' : first.includes('\t') ? '\t' : ',';
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === '"') {
      if (quoted && source[index + 1] === '"') { field += '"'; index++; }
      else if (quoted || !field) quoted = !quoted;
      else throw new Error('Проверьте кавычки в CSV.');
    } else if (!quoted && (char === delimiter || char === '\r' || char === '\n')) {
      row.push(field);
      field = '';
      if (char !== delimiter) {
        rows.push(row);
        row = [];
        if (char === '\r' && source[index + 1] === '\n') index++;
      }
    } else {
      field += char;
    }
    if (rows.length > 2001 || row.length > 60) throw new Error('Файл должен содержать до 2000 строк и 60 столбцов.');
  }
  if (quoted) throw new Error('В CSV есть незакрытые кавычки.');
  if (field || row.length) rows.push([...row, field]);
  return rows;
}

function checkWorkbookSize(buffer) {
  const marker = Buffer.from([0x50, 0x4b, 5, 6]);
  const end = buffer.lastIndexOf(marker);
  if (end < 0 || end + 22 > buffer.length) throw new Error('Файл не является XLSX.');
  const entries = buffer.readUInt16LE(end + 10);
  let cursor = buffer.readUInt32LE(end + 16);
  let total = 0;
  if (entries > 100) throw new Error('Слишком сложный XLSX.');
  for (let index = 0; index < entries; index++) {
    if (cursor + 46 > end || buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('Повреждённый XLSX.');
    total += buffer.readUInt32LE(cursor + 24);
    if (total > 8_000_000) throw new Error('Содержимое XLSX слишком большое.');
    cursor += 46 + buffer.readUInt16LE(cursor + 28) + buffer.readUInt16LE(cursor + 30) + buffer.readUInt16LE(cursor + 32);
  }
}

export async function parseReadings(filename, buffer) {
  let rows;
  if (/\.xlsx$/i.test(filename)) {
    checkWorkbookSize(buffer);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(buffer);
    const sheet = book.worksheets[0];
    if (!sheet || sheet.rowCount > 2001 || sheet.columnCount > 60) throw new Error('Первый лист должен содержать до 2000 строк и 60 столбцов.');
    rows = [];
    sheet.eachRow({ includeEmpty: true }, row => rows.push(row.values.slice(1)));
  } else if (/\.csv$/i.test(filename)) {
    rows = csvRows(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  } else throw new Error('Загрузите CSV в UTF-8 или XLSX.');
  if (!rows.length) throw new Error('Файл пуст.');
  const headers = rows[0].map(value => String(value ?? '').trim().toLowerCase());
  const indexes = [['meter', 'счётчик', 'счетчик', 'id счётчика'], ['day', 'дата'], ['value', 'показание']]
    .map(names => headers.findIndex(header => names.includes(header)));
  if (indexes.includes(-1)) throw new Error('В первой строке нужны столбцы meter, day, value.');
  const parsed = rows.slice(1).flatMap((row, index) => {
    if (!row.some(value => value != null && String(value).trim())) return [];
    const [meter, day, value] = indexes.map(column => row[column]);
    return [{ row: index + 2, meter: /^\d+$/.test(String(meter ?? '').trim()) ? Number(meter) : null,
      day: day instanceof Date && !Number.isNaN(+day) ? day.toISOString().slice(0, 10) : typeof day === 'string' ? day.trim() : null,
      value: /^\d+(?:[.,]\d+)?$/.test(String(value ?? '').trim()) ? Number(String(value).trim().replace(',', '.')) : null }];
  });
  if (!parsed.length) throw new Error('В файле нет показаний.');
  return parsed;
}

export function importReadings(db, rows, { commit, allowed }) {
  const results = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      let status;
      let error;
      try {
        if (allowed && !allowed.has(row.meter)) throw new Error('Счётчик недоступен для этой учётной записи.');
        status = saveReading(db, row, null, true) ? 'new' : 'duplicate';
      } catch (failure) {
        if (failure.code?.startsWith('ERR_SQLITE')) throw failure;
        status = 'error';
        error = failure.message;
      }
      results.push({ ...row, status, error });
    }
    const saved = commit && !results.some(row => row.status === 'error');
    db.exec(saved ? 'COMMIT' : 'ROLLBACK');
    return { saved, results };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function workbook(rows, format) {
  if (format === 'csv') {
    const escape = value => {
      let cell = String(value ?? '');
      if (typeof value === 'string' && /^[=+\-@\t\r]/.test(cell)) cell = "'" + cell;
      return '"' + cell.replaceAll('"', '""') + '"';
    };
    return Buffer.from('\uFEFF' + rows.map(row => row.map(escape).join(';')).join('\r\n'));
  }
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Данные', { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.addRows(rows);
  sheet.getRow(1).font = { bold: true };
  sheet.columns.forEach((column, index) => { column.width = index === 0 ? 28 : 19; });
  return Buffer.from(await book.xlsx.writeBuffer());
}
