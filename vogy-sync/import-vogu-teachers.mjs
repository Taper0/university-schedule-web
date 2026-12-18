import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { packTeacherSchedules } from './pack-teacher-schedules.mjs';

// Публичная выдача университета читается при импорте. В браузере загружается
// общий упакованный файл университета, без CORS-прокси и обхода авторизации.
const base = 'https://tt2.vogu35.ru/';
const directory = fileURLToPath(new URL('../data-import/vogu-teachers/', import.meta.url));
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date());
const shift = n => new Date(Date.parse(`${today}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const from = process.argv[3] ?? shift(-31), to = process.argv[4] ?? shift(31);
if (![from, to].every(x => /^\d{4}-\d{2}-\d{2}$/.test(x)) || from > to) throw new Error('Неверный период');
const page = await fetch(base, { signal: AbortSignal.timeout(30000) });
if (!page.ok) throw new Error(`Источник: HTTP ${page.status}`);
const html = await page.text();
const decode = s => s.replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
const embedded = id => {
  const match = html.match(new RegExp(`id="${id}" data-json="([^"]*)"`));
  if (!match) throw new Error(`Нет ${id}`);
  return JSON.parse(decode(match[1]));
};
const teachers = embedded('jsonTeachers'), groups = embedded('jsonGroups');
const byGroup = new Map(groups.map(g => [g.name, String(g.id)]));
const token = html.match(/name="csrfmiddlewaretoken" value="([^"]+)"/)?.[1];
if (!token) throw new Error('Нет публичного CSRF-токена');
const cookie = page.headers.getSetCookie().map(x => x.split(';')[0]).join('; ');
const types = { 'Лекция': 'lecture', 'Практика': 'practice', 'Лабораторная': 'lab', 'Экзамен': 'exam', 'Гос.экзамен': 'exam', 'Зачёт': 'credit', 'Диф.зачет': 'credit', 'Консультация': 'consultation' };
const requested = process.argv[2] === '--all' ? teachers : teachers.filter(t => (process.argv[2] ?? '551,1').split(',').includes(String(t.id)));
if (!requested.length) throw new Error('Преподаватель не найден');
await mkdir(directory, { recursive: true });
let completed = 0;
const failures = [];
async function load(teacher) {
  const response = await fetch(base, { method: 'POST', signal: AbortSignal.timeout(30000), headers: {
    Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRFToken': token, Cookie: cookie, Referer: base, Origin: new URL(base).origin,
  }, body: JSON.stringify({ teacher_id: String(teacher.id), date_start: from, date_end: to, selected_lesson_type: 'typical' }) });
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), {status: response.status});
  const data = await response.json();
  if (data.search_for !== 'teacher_id' || !Array.isArray(data.schedule)) throw new Error('Неизвестный формат');
  const lessons = [], returned = new Set();
  for (const week of data.schedule) {
    if (!week || Array.isArray(week) || typeof week !== 'object') continue;
    for (const day of Object.values(week)) {
      if (!Array.isArray(day) || !Array.isArray(day[0])) throw new Error('Неизвестный день');
      const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(day[1]);
      if (!match) throw new Error('Неизвестная дата');
      const date = `${match[3]}-${match[2]}-${match[1]}`;
      if (date < from || date > to) continue;
      returned.add(date);
      for (const row of day[0]) {
        const time = /^(\d{2}:\d{2})(?:\s*-\s*(\d{2}:\d{2}))?$/.exec(row[0]);
        const location = /^к\.\s*(.+?),\s*ауд\.\s*(.*)$/.exec(row[2]);
        const subgroup = String(row[5]).trim();
        if (!time || (subgroup && !/^\d+\s+подгруппа$/.test(subgroup))) throw new Error(`Неизвестный формат занятия: ${JSON.stringify([row[0], row[5]])}`);
        const groupName = String(row[6]).trim(), groupId = byGroup.get(groupName) ?? `name:${groupName}`;
        lessons.push({ id: `vogu:${row[7]}:${date}:${groupId}`, date, timeStart: time[1], timeEnd: time[2] ?? '', subject: row[4],
          teacher: teacher.full_name, room: location?.[2] ?? row[2], buildingId: location?.[1] ?? null, universityId: 'vogu',
          type: types[row[1]] ?? 'other', typeLabel: row[1], groupId, groupName, subgroup: subgroup ? Number.parseInt(subgroup) : null });
      }
    }
  }
  // Воскресенья отсутствуют в сетке источника. Добавляем лишь воскресенья
  // внутри действительно возвращённых недель, не объявляя прочие даты проверенными.
  const observed = [...returned].sort();
  if (observed.length) for (let date = observed[0]; date <= observed.at(-1); date = new Date(Date.parse(`${date}T12:00:00Z`) + 86400000).toISOString().slice(0, 10)) {
    if (new Date(`${date}T12:00:00Z`).getUTCDay() === 0) returned.add(date);
  }
  const snapshot = { schemaVersion: 1, universityId: 'vogu', teacherId: String(teacher.id),
    lessons: [...new Map(lessons.map(l => [l.id, l])).values()], loadedPeriods: [...returned].sort().map(date => ({ from: date, to: date })),
    publishedPeriod: null, lastUpdated: new Date().toISOString(), sourceUpdatedAt: data.last_update ?? null, source: 'snapshot' };
  await writeFile(`${directory}/teacher-${teacher.id}.json`, JSON.stringify(snapshot));
}
// Два одновременных запроса и пауза снижают нагрузку на университетский сайт.
const queue = [...requested];
let stopped = false;
async function loadWithRetry(teacher) {
  for (let attempt = 0; ; attempt++) {
    try { return await load(teacher); }
    catch (error) {
      const temporary = error.name === 'TimeoutError' || error.cause?.code || error.status >= 500;
      if (!temporary || attempt >= 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 2000 * (attempt + 1)));
    }
  }
}
await Promise.all([0, 1].map(async () => {
  while (queue.length && !stopped) {
    const teacher = queue.shift();
    try { await loadWithRetry(teacher); completed++; }
    catch (error) {
      failures.push({ id: teacher.id, error: String(error) });
      if (process.env.VOGY_REQUIRE_COMPLETE === '1' || [403, 429].includes(error.status)) stopped = true;
    }
    if ((completed + failures.length) % 50 === 0) {
      console.log(`${completed} imported, ${failures.length} failed`);
      process.emit('vogy-progress',completed);
    }
    await new Promise(resolve => setTimeout(resolve, process.env.VOGY_REQUIRE_COMPLETE === '1' ? 750 : 150));
  }
}));
if (failures.length) throw Error('Выгрузка не завершена. ' + JSON.stringify(failures.slice(0, 3)));
const catalogPath = fileURLToPath(new URL('../public/data/catalog.json', import.meta.url));
const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
catalog.teachers = teachers.map(t => ({ id: String(t.id), name: t.full_name, universityId: 'vogu' }));
await writeFile(catalogPath, JSON.stringify(catalog, null, 2) + '\n');
await packTeacherSchedules();
console.log(JSON.stringify({ completed, failures, from, to }));
