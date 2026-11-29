import { fileURLToPath } from 'node:url';
import { createWorker, PSM } from 'tesseract.js';

let busy = false;

export function receiptFields(text) {
  const labels = {
    current: '(?:текущ\\p{L}*|конечн\\p{L}*)[ \\t]+показани\\p{L}*|показани\\p{L}*[ \\t]+текущ\\p{L}*',
    previous: '(?:предыдущ\\p{L}*|начальн\\p{L}*)[ \\t]+показани\\p{L}*',
    volume: 'расход(?:[ \\t]+за[ \\t]+период)?|объ[её]м[ \\t]+потребления|потреблено',
    amount: 'начислено(?:[ \\t]+за[ \\t]+период)?|сумма[ \\t]+начисления',
    tariff: 'тариф'
  };
  const fields = {};
  for (const [key, label] of Object.entries(labels)) {
    const pattern = new RegExp('^[ \\t]*(?:' + label + ')[ \\t]*[:=–-]?[ \\t]*(\\d(?:[\\d \\u00a0\\u202f]*\\d)?(?:[.,]\\d+)?)(?![\\d.,])', 'gimu');
    const values = [...new Set([...text.matchAll(pattern)].map(match => Number(match[1].replace(/\s/gu, '').replace(',', '.')))
      .filter(value => Number.isFinite(value) && value <= Number.MAX_SAFE_INTEGER))];
    fields[key] = values.length === 1 ? values[0] : null;
  }
  return { text: text.trim().slice(0, 4000), value: fields.current, fields };
}

export async function recognizeReading(image, receipt = false) {
  if (busy) return { status: 429, data: { error: 'Распознаётся другое фото. Повторите чуть позже.' } };
  busy = true;
  let worker;
  try {
    const language = receipt ? 'rus' : 'eng';
    const langPath = fileURLToPath(new URL('./node_modules/@tesseract.js-data/' + language + '/4.0.0_best_int/', import.meta.url));
    worker = await createWorker(language, 1, { langPath, cacheMethod: 'none' });
    await worker.setParameters({
      tessedit_pageseg_mode: receipt ? PSM.AUTO : PSM.SINGLE_LINE,
      ...(receipt ? {} : { tessedit_char_whitelist: '0123456789.,' })
    });
    const { data } = await worker.recognize(image);
    if (receipt && data.text.trim()) return { status: 200, data: receiptFields(data.text) };
    const text = data.text.trim();
    const value = Number(text.replace(',', '.'));
    if (!/^\d+(?:[.,]\d+)?$/.test(text) || !Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER) {
      return { status: 422, data: { error: 'Цифры не распознаны. Крупно сфотографируйте только строку показаний или введите число вручную.' } };
    }
    return { status: 200, data: { value } };
  } finally {
    try {
      await worker?.terminate();
    } finally {
      busy = false;
    }
  }
}
